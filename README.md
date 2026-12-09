<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/almyty-logo-dark.svg">
    <img alt="almyty" src="docs/brand/almyty-logo-light.svg" width="220">
  </picture>
</p>

# Build an AI assistant with your own tools

almyty is a visual builder. Choose a model, connect your software, and decide what your AI can do on its own.

A customer asks, “Where’s my order?” Connect your store’s API and give the AI permission to look up shipments. Leave refunds switched off. The same lookup can power your support chat or plug into an AI you already use.

[Open the builder](https://app.almyty.com/) · [Give an existing AI a tool](https://docs.almyty.com/examples/your-api-in-a-coding-assistant) · [Self-host almyty](https://docs.almyty.com/self-hosting)

## Pick something to build

- **A personal assistant.** Connect your calendar and inbox. Choose what it remembers and how often it checks for clashes. Tick *Ask first* for calendar changes so it needs your OK to move a meeting. [Build it step by step](https://docs.almyty.com/tutorials/personal-assistant)
- **A coding agent on your own machine.** Connect your machine. Give one coding assistant the function to write and another its tests. Review the files they changed. [Build a coding team](https://docs.almyty.com/examples/multi-vendor-coding-fleet)
- **An AI feature for your app.** Pick the functions it can use. Draw the steps yourself or let the model choose them. Call it from your app or put it in a chat on your site. [Build a web chat](https://docs.almyty.com/examples/website-product-chat)

## Quick start

Open the hosted builder and confirm your email to try the starter model. You can connect your own model under **Models**.

For local development with Docker Compose:

```sh
git clone https://github.com/almyty-inc/almyty.git
cd almyty
docker compose up --build -d
```

Open [localhost:4001](http://localhost:4001). For a deployment with the prebuilt `almyty/almyty` image, follow the [self-hosting guide](https://docs.almyty.com/self-hosting#single-image).

[CLI](https://docs.almyty.com/cli/authentication) · [Manage almyty through MCP](https://docs.almyty.com/control-via-mcp) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

## License

The core is Apache-2.0. The Enterprise Edition in `backend/ee/` has a commercial license. [Licensing details](LICENSING.md)
