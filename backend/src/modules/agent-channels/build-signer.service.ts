import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { promises as fs } from 'fs';
import { join } from 'path';

import { Credential, CredentialType } from '../../entities/credential.entity';
import { AgentChannel } from '../../entities/agent-channel.entity';
import { BUILD_PLATFORMS, type SigningKind } from './build-targets';
import type { ToolchainRunner } from './build-toolchain';
import {
  APPLE_API_KEY_FILENAME,
  CERTIFICATE_FILENAME,
  SIGNING_TOOL,
  adhocSignArgs,
  appleNotarizeArgs,
  appleSignArgs,
  authenticodeSignArgs,
  describeSigningFailure,
  identityFromConfig,
  signingReadiness,
  type SigningOutcome,
} from './build-signing';

/** Where the certificate password is written, for the tool to read. */
const PASSWORD_FILENAME = 'certificate-password';

/** Whether a file starts with a zip local-file header ("PK\x03\x04"). */
export async function isZip(path: string): Promise<boolean> {
  const handle = await fs.open(path, 'r').catch(() => null);
  if (!handle) return false;
  try {
    const head = Buffer.alloc(4);
    const { bytesRead } = await handle.read(head, 0, 4, 0);
    return bytesRead === 4 && head.equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  } finally {
    await handle.close();
  }
}
/**
 * Signing a built artifact as the customer.
 *
 * Deliberately never guesses which certificate to use. A channel
 * names one, or the build stays unsigned and says so. Signing software
 * with an identity nobody chose is not a convenience.
 */
@Injectable()
export class BuildSignerService {
  constructor(
    @InjectRepository(Credential)
    private readonly credentials: Repository<Credential>,
    @InjectRepository(AgentChannel)
    private readonly channels: Repository<AgentChannel>,
  ) {}

  /** What a platform needs signed, if anything. */
  kindFor(platformId: string): SigningKind {
    return BUILD_PLATFORMS[platformId]?.signing ?? 'none';
  }

  /**
   * Sign in place, or explain why not.
   *
   * Every failure here leaves the artifact intact and unsigned rather
   * than failing the build: an unsigned build that says it is unsigned
   * is still useful, and the operator is told what to fix.
   */
  async sign(params: {
    channelId: string | null;
    platform: string;
    artifactPath: string;
    workDir: string;
    runner: ToolchainRunner;
    /**
     * The identifier the artifact was packaged under, used when the
     * channel has not set one of its own (the packager's default).
     */
    bundleId?: string;
  }): Promise<SigningOutcome> {
    const kind = this.kindFor(params.platform);
    if (kind === 'none') {
      return { signed: false, notarised: false, error: null, log: '' };
    }

    const channel = await this.channelFor(params.channelId);

    // A macOS desktop build is a zipped .app, and rcodesign refuses a
    // zip ("specified path is not of a recognized type"). Signing has to
    // happen to the bundle inside, which is then zipped again. Read off
    // the file's first bytes, not its name: the name follows the
    // packaging the build asked for, the bytes follow what was built.
    if (kind === 'apple' && (await isZip(params.artifactPath))) {
      return this.inMacBundle(params, (appPath) =>
        this.signArtifact(kind, channel, { ...params, artifactPath: appPath }),
      );
    }
    return this.signArtifact(kind, channel, params);
  }

  private async signArtifact(
    kind: SigningKind,
    channel: AgentChannel | null,
    params: { artifactPath: string; workDir: string; runner: ToolchainRunner; bundleId?: string },
  ): Promise<SigningOutcome> {
    const credential = await this.credentialFor(channel);
    if (!credential) {
      // Shipping unsigned is a legitimate choice, and often the only
      // one available while a Developer ID is somewhere in Apple's
      // paperwork. Ad-hoc sign it anyway: the whole bundle sealed under
      // the customer's own identifier, which macOS treats as an app from
      // an unidentified developer (Open Anyway), instead of the linker's
      // partial signature that it calls damaged.
      const stamped = await this.stampIdentifier(kind, channel, params);
      return {
        signed: false,
        notarised: false,
        error: 'No signing certificate is selected, so this ships unsigned.',
        log: stamped,
      };
    }

    const { identity, missing } = identityFromConfig(kind, credential.getDecryptedConfig());
    if (!identity) {
      return {
        signed: false,
        notarised: false,
        error: `That signing credential is missing ${missing.join(', ')}.`,
        log: '',
      };
    }

    const readiness = await signingReadiness(kind, params.runner);
    if (!readiness.ready) {
      return { signed: false, notarised: false, error: readiness.reason, log: '' };
    }

    const certificatePath = join(params.workDir, CERTIFICATE_FILENAME);
    const passwordPath = join(params.workDir, PASSWORD_FILENAME);

    try {
      // 0o600 because a build host runs other tenants' builds, and the
      // window between writing this and deleting it is a real window.
      await fs.writeFile(certificatePath, identity.certificate, { mode: 0o600 });
      await fs.writeFile(passwordPath, identity.certificatePassword, { mode: 0o600 });

      const bundleId = channel?.configuration?.bundleId || params.bundleId;

      return kind === 'apple'
        ? await this.signApple(identity, params, certificatePath, passwordPath, bundleId)
        : await this.signAuthenticode(params, certificatePath, passwordPath);
    } finally {
      // Before the scratch directory is removed rather than relying on
      // it, so a failure to clean up the directory does not leave a
      // private key behind.
      await fs.rm(certificatePath, { force: true }).catch(() => undefined);
      await fs.rm(passwordPath, { force: true }).catch(() => undefined);
      await fs
        .rm(join(params.workDir, APPLE_API_KEY_FILENAME), { force: true })
        .catch(() => undefined);
    }
  }

  /**
   * Run `step` on the .app inside a zipped macOS build, then zip the
   * bundle back over the original.
   *
   * `zip -y` keeps the symlinks an Electron framework is built from
   * (Versions/Current); following them would double the size and break
   * the signature. When the zip cannot be opened the artifact is left
   * exactly as it was.
   */
  private async inMacBundle(
    params: { artifactPath: string; workDir: string; runner: ToolchainRunner },
    step: (appPath: string) => Promise<SigningOutcome>,
  ): Promise<SigningOutcome> {
    const extractDir = join(params.workDir, 'mac-bundle');
    try {
      await fs.mkdir(extractDir, { recursive: true });
      const unzipped = await params.runner.run('unzip', ['-q', params.artifactPath, '-d', extractDir], {
        cwd: params.workDir,
      });
      const entries = unzipped.ok
        ? await fs.readdir(extractDir, { withFileTypes: true }).catch(() => [])
        : [];
      const app = entries.find((entry) => entry.isDirectory() && entry.name.endsWith('.app'));
      if (!app) {
        return {
          signed: false,
          notarised: false,
          error: 'The macOS build could not be opened for signing, so it ships with only the linker signature.',
          log: unzipped.output,
        };
      }

      const outcome = await step(join(extractDir, app.name));

      const rezipped = `${params.artifactPath}.signed.zip`;
      const zipped = await params.runner.run('zip', ['-qry', rezipped, app.name], { cwd: extractDir });
      if (!zipped.ok) {
        await fs.rm(rezipped, { force: true }).catch(() => undefined);
        return {
          signed: false,
          notarised: false,
          error: 'The signed macOS app could not be zipped again, so the build ships as packaged.',
          log: `${outcome.log}\n${zipped.output}`.trim(),
        };
      }
      await fs.rename(rezipped, params.artifactPath);
      return outcome;
    } finally {
      await fs.rm(extractDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Ad-hoc sign, so an unsigned artifact carries a complete signature
   * under the customer's identifier.
   *
   * Best effort in every direction: only Apple platforms care, only
   * when a bundle id is known, and only when the tool is present. A
   * failure here changes nothing about the artifact that was already
   * going to ship.
   */
  private async stampIdentifier(
    kind: SigningKind,
    channel: AgentChannel | null,
    params: { artifactPath: string; workDir: string; runner: ToolchainRunner; bundleId?: string },
  ): Promise<string> {
    const bundleId = channel?.configuration?.bundleId || params.bundleId;
    if (kind !== 'apple' || !bundleId) return '';

    const tool = SIGNING_TOOL.apple!;
    if (!(await params.runner.available(tool))) return '';

    const result = await params.runner.run(tool, adhocSignArgs(params.artifactPath, bundleId), {
      cwd: params.workDir,
    });
    return result.output;
  }

  private async signApple(
    identity: { appleApiKeyId?: string; appleApiIssuer?: string; appleApiKey?: string },
    params: { artifactPath: string; workDir: string; runner: ToolchainRunner },
    certificatePath: string,
    passwordPath: string,
    bundleId?: string,
  ): Promise<SigningOutcome> {
    const tool = SIGNING_TOOL.apple!;

    const signed = await params.runner.run(
      tool,
      appleSignArgs(params.artifactPath, certificatePath, passwordPath, bundleId),
      { cwd: params.workDir },
    );
    if (!signed.ok) {
      return {
        signed: false,
        notarised: false,
        error: describeSigningFailure('apple', signed),
        log: signed.output,
      };
    }

    // Signing satisfies "who made this". Notarisation satisfies "Apple
    // has seen this", which is the one Gatekeeper actually enforces on
    // a download, so a signed-but-unnotarised app still gets refused.
    const apiKeyPath = join(params.workDir, APPLE_API_KEY_FILENAME);
    await fs.writeFile(
      apiKeyPath,
      JSON.stringify({
        key_id: identity.appleApiKeyId,
        issuer_id: identity.appleApiIssuer,
        private_key: identity.appleApiKey,
      }),
      { mode: 0o600 },
    );

    const notarised = await params.runner.run(
      tool,
      appleNotarizeArgs(params.artifactPath, apiKeyPath),
      { cwd: params.workDir },
    );

    if (!notarised.ok) {
      // The signature is real and stays. Saying it is notarised when
      // Apple has not seen it is how someone ships an app that opens on
      // the machine that built it and nowhere else.
      return {
        signed: true,
        notarised: false,
        error:
          'Signed, but Apple did not accept it for notarisation, so macOS will still warn on download.',
        log: `${signed.output}\n${notarised.output}`,
      };
    }

    return {
      signed: true,
      notarised: true,
      error: null,
      log: `${signed.output}\n${notarised.output}`,
    };
  }

  private async signAuthenticode(
    params: { artifactPath: string; workDir: string; runner: ToolchainRunner },
    certificatePath: string,
    passwordPath: string,
  ): Promise<SigningOutcome> {
    const tool = SIGNING_TOOL.authenticode!;
    const outputPath = `${params.artifactPath}.signed`;

    const result = await params.runner.run(
      tool,
      authenticodeSignArgs(params.artifactPath, certificatePath, passwordPath, outputPath),
      { cwd: params.workDir },
    );

    if (!result.ok) {
      await fs.rm(outputPath, { force: true }).catch(() => undefined);
      return {
        signed: false,
        notarised: false,
        error: describeSigningFailure('authenticode', result),
        log: result.output,
      };
    }

    // osslsigncode writes beside the input, so the signed copy replaces
    // the original and the caller reads one path either way.
    await fs.rename(outputPath, params.artifactPath);

    // Windows has no separate notarisation step; a timestamped
    // Authenticode signature is the whole of it.
    return { signed: true, notarised: true, error: null, log: result.output };
  }

  /**
   * The certificate this channel names, if it names one.
   *
   * Only a code-signing credential in the same organization is
   * accepted, so an id copied from somewhere else resolves to nothing
   * rather than to another tenant's key.
   */
  private async channelFor(channelId: string | null): Promise<AgentChannel | null> {
    if (!channelId) return null;
    return this.channels.findOne({ where: { id: channelId } });
  }

  private async credentialFor(channel: AgentChannel | null): Promise<Credential | null> {
    const credentialId = channel?.configuration?.signingCredentialId;
    if (!credentialId || typeof credentialId !== 'string') return null;

    return this.credentials.findOne({
      where: {
        id: credentialId,
        organizationId: channel!.organizationId,
        type: CredentialType.CODE_SIGNING,
        isActive: true,
      },
    });
  }
}
