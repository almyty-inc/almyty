import { BUILD_PLATFORMS } from './build-targets';

/**
 * What to tell the people you hand an artifact to.
 *
 * Unsigned is a legitimate way to ship. Inside a company it is often
 * the only way anyone is going to ship this quarter, because a
 * Developer ID takes weeks of someone else's paperwork. What is not
 * legitimate is handing someone a download that refuses to open and
 * letting them work out why.
 *
 * So an unsigned build comes with the sentence its recipients need, and
 * where an operating system will simply refuse, the exact command that
 * clears it. Signed builds need none of this, which is the point of
 * signing and the reason the note says so.
 */

/**
 * The name a finished artifact downloads as.
 *
 * Exported so the download route and the instructions we hand out cannot
 * drift: a command naming a file that is not there is worse than no
 * command, because the recipient assumes they did something wrong.
 */
export function downloadedFilename(
  appSlug: string,
  version: string | null,
  platform: string,
  artifactKey: string | null,
): string {
  const extension = artifactKey?.includes('.')
    ? artifactKey.slice(artifactKey.lastIndexOf('.') + 1)
    : null;
  const stem = `${appSlug}-${version ?? '0.0.0'}-${platform}`;
  return extension ? `${stem}.${extension}` : stem;
}

/**
 * A value a POSIX shell will read as one literal argument.
 *
 * The product name reaches this from a form field and ends up in a
 * command an operator pastes into a terminal, or passes to the people
 * they ship to. A name containing a quote would otherwise close the
 * quoting and everything after it would run.
 */
export function shellQuote(value: string): string {
  // Single quotes are literal in POSIX shells except for the quote
  // itself, which is closed, escaped, and reopened.
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface Handoff {
  /** One line on what the recipient will meet. */
  summary: string;
  /** The command that gets past it, when one exists. */
  command: string | null;
  /** What the command is for, so nobody runs it blind. */
  commandNote: string | null;
}

/**
 * macOS quarantines anything downloaded from a browser and refuses to
 * open it unless it is signed *and* notarised. Removing the flag is
 * what a recipient would otherwise be told to do by a support article,
 * so it is better to hand it over than to make them search.
 */
const MACOS_QUARANTINE_NOTE =
  'Clearing the quarantine flag, which macOS sets on anything downloaded from a browser. Only run this on a file you know the origin of.';

/** Why the executable-bit command is there. */
const EXEC_BIT_NOTE =
  'Browsers save downloads without permission to run. This marks the file as a program; it changes nothing else.';
export function handoffFor(
  platformId: string,
  signed: boolean,
  appName = 'the app',
  filename = 'the downloaded file',
): Handoff {
  const platform = BUILD_PLATFORMS[platformId];

  if (!platform) {
    return { summary: 'Unknown platform.', command: null, commandNote: null };
  }

  // What was produced, read off the file rather than the platform: a
  // terminal app and a desktop app for the same platform are a bare
  // executable and a bundle, and the platform table cannot tell them apart.
  const isBundle = /\.(zip|dmg)$/i.test(filename);
  const isWindows = platform.signing === 'authenticode';
  // A browser never saves a download as executable, so a bare program (or
  // an AppImage) needs its executable bit before it will start.
  const needsExecBit = !isWindows && !isBundle;
  const file = shellQuote(`./${filename}`);
  const chmod = `chmod +x ${file}`;
  const run = `Then start it with ./${filename}.`;

  if (platform.signing === 'none') {
    return {
      summary: `Linux does not expect signed binaries, but a download is never executable. Recipients mark it executable once, in the folder they saved it to. ${run}`,
      command: chmod,
      commandNote: EXEC_BIT_NOTE,
    };
  }

  if (signed) {
    return needsExecBit
      ? {
          summary: `Signed as you, so macOS lets ${appName} run. A download is never executable, so recipients mark it executable once. ${run}`,
          command: chmod,
          commandNote: EXEC_BIT_NOTE,
        }
      : { summary: `Signed as you, so ${appName} opens without a warning.`, command: null, commandNote: null };
  }

  if (isWindows) {
    return {
      summary:
        'Windows shows a SmartScreen warning the first time. Tell recipients to choose "More info", then "Run anyway". There is no command that skips this.',
      command: null,
      commandNote: null,
    };
  }

  // Apple, unsigned. The artifact runs once the flag is gone: an
  // unsigned build is still ad-hoc signed, which is what Apple silicon
  // requires to execute at all. Gatekeeper's download check is the
  // whole of the barrier.
  if (isBundle) {
    return {
      summary: `Recipients unzip the download and move ${appName} to Applications. macOS refuses to open it the first time because it is not notarised: they right-click the app and choose Open, or open it once and choose Open Anyway under System Settings > Privacy & Security. Or they run the command below once in Terminal.`,
      command: `xattr -dr com.apple.quarantine ${shellQuote(`/Applications/${appName}.app`)}`,
      commandNote: MACOS_QUARANTINE_NOTE,
    };
  }

  // A terminal program: started from a shell, so there is nothing in
  // Finder to right-click, and it needs its executable bit as well.
  return {
    summary: `macOS blocks a downloaded program that is not notarised. Recipients run the command below once in Terminal, in the folder they saved it to. ${run} Without Terminal: run it once, choose Allow Anyway under System Settings > Privacy & Security, and run it again.`,
    command: `${chmod} && xattr -d com.apple.quarantine ${file}`,
    commandNote: `Marks it executable and clears the quarantine flag macOS sets on anything downloaded from a browser. Only run this on a file you know the origin of.`,
  };
}

/**
 * The handoff for one build, or null when it has nothing to hand out.
 *
 * Only a build that succeeded and stored a file has a download. A failed
 * desktop build used to carry the terminal app's chmod-and-run text,
 * because with no artifact the filename had no extension and so read as a
 * bare program.
 */
export function handoffForBuild(
  build: {
    status: string;
    platform: string;
    signed: boolean;
    version: string | null;
    artifactKey: string | null;
  },
  appName: string,
  appSlug: string,
): Handoff | null {
  if (build.status !== 'succeeded' || !build.artifactKey) return null;
  return handoffFor(
    build.platform,
    build.signed,
    appName,
    downloadedFilename(appSlug, build.version, build.platform, build.artifactKey),
  );
}
