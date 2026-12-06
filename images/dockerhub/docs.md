# almyty docs

The image behind [docs.almyty.com](https://docs.almyty.com) — published for deployment transparency and air-gapped installs where you want the documentation next to the platform. Most self-hosters don't need it: the hosted docs cover self-hosted installs too.

```sh
docker run -p 3000:3000 almyty/docs:latest
```

Looking for the platform itself? Start with [`almyty/almyty`](https://hub.docker.com/r/almyty/almyty).

## Which tag?

**Use `latest`**, or pin a release line like `0.2` or an exact release like `0.2.58`, and stop reading.

Everything else on the tags page is machinery: `dev` / `staging` / `prod` and `*-<sha>` are our CI's internal build stream (not releases — don't self-host from them), and `sha256-*.sig` / `.att` are the cosign signatures and SBOM attestations for the release images.

## Verify what you pull

Releases are signed with cosign (keyless, GitHub OIDC) and carry an SPDX SBOM:

```sh
cosign verify almyty/docs:latest \
  --certificate-identity-regexp 'https://github\.com/almyty-inc/almyty/.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```


---

[almyty.com](https://almyty.com) · [Docs](https://docs.almyty.com/self-hosting) · [Source](https://github.com/almyty-inc/almyty) · [Releases](https://github.com/almyty-inc/almyty/releases) · Apache-2.0 core · © 2026 Almyty Inc.
