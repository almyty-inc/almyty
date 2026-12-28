import { managementInstructions } from '../almyty-mcp.service';

/**
 * Asked to "make it a Mac app", an MCP client wrote its own SwiftUI app:
 * nothing it was told tied a Mac app to a desktop channel. And it handed
 * out a production address for a staging web chat.
 */
describe('the management MCP server instructions', () => {
  const staging = { PUBLIC_API_URL: 'https://api.staging.almyty.com/', HOSTED_CHAT_BASE_DOMAIN: 'staging.almyty.app' };

  it('tie a Mac, desktop or terminal app to the desktop and tui channels and build_channel', () => {
    const text = managementInstructions(staging);
    expect(text).toMatch(/Mac app/);
    expect(text).toMatch(/do not write one yourself/);
    expect(text).toMatch(/desktop/);
    expect(text).toMatch(/tui/);
    expect(text).toMatch(/build_channel/);
    expect(text).toMatch(/macos-arm64/);
    // The app opens the web chat, so that comes first.
    expect(text).toMatch(/web channel must be live first/);
  });

  it('name this deployment: its API host and where its web chats answer', () => {
    const text = managementInstructions(staging);
    expect(text).toContain('This connection belongs to https://api.staging.almyty.com;');
    expect(text).toContain('https://<slug>.staging.almyty.app');
    expect(text).toMatch(/never build an address yourself/);
  });

  it('leave the API host out when the deployment has none configured', () => {
    const text = managementInstructions({});
    expect(text).not.toMatch(/This connection belongs to/);
    expect(text).toContain('https://<slug>.almyty.app');
  });
});
