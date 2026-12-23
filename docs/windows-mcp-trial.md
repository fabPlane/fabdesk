# Try fabPlane on Windows x64

Sign in to GitHub to download the Actions artifacts. No source checkout
or connection to the build machine is required. Use a new project for
each test. These are preview builds. GitHub keeps the downloads for up
to seven days after each build.

## Desktop

1. Open the [Desktop build](https://github.com/fabPlane/fabdesk/actions/runs/51275850137).
   Under **Artifacts**, download **installers-bun-windows-x64**.
2. Extract the ZIP, run the installer and open fabPlane. Create a PCB
   project and give the built-in chat the design request below. No
   separate MCP package or Node.js installation is needed.

## Standalone MCP

1. With Desktop closed, use [Node.js 24 LTS](https://nodejs.org/en/download)
   or another Node.js version 22 or newer. Keep at least 10 GiB free.
2. Open the [candidate builds](https://github.com/fabPlane/fabdesk/actions?query=branch%3Afeat%2Fmcp-agent-install+workflow%3A%22Native+MCP%22).
   Open the latest successful **Native MCP** run. Under **Artifacts**,
   download **mcp-windows-x64**. Extract the outer ZIP to a short path
   such as `C:\fab-mcp`. Keep the inner `.tgz` intact.
3. Open the extracted folder with a coding agent that can run local
   commands. Give it this message followed by the design request.

> Follow INSTALL.md here to install fabPlane MCP and start a new board.
> Verify standalone edit access and continue in this session using the
> included MCP client if native tools aren't visible.

## Design request

> Design a small two-layer USB-C powered LED board. Include separate
> 5.1 kΩ CC pull-downs, a 100 nF bypass capacitor and one LED with a
> 1 kΩ series resistor. Place and route it, run DRC and ERC, check
> schematic parity and report where you saved the PCB and schematic.

Look for a saved, routed PCB and schematic, zero errors, no unconnected
pads and no parity differences. Check the USB-C connector against the
board edge visually. This test does not establish manufacturing readiness.
