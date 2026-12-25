---
name: onboarding
description: Check the fabPlane connection, open the Boards view and check shopping access when the user chooses Set up or asks for onboarding.
---

# Set up fabPlane

1. Call `fabplane_status` to check runtime mode, permissions, and engine/cloud readiness (works offline with no project).
   Call `read_guide` with `{"topic":"getting-started"}` for runtime-aware next steps.
2. If listed, call `board_viewer` with `{}` to open fabPlane Boards and list projects.
   Otherwise use `project_status` with the known project ID, name or absolute path.
   A missing project or viewer does not mean the server is offline.
3. If the `fabdesk` server is unreachable, check that `fabplane-mcp doctor` works on the host PATH.
   Reuse the installed native launcher or follow https://github.com/fabPlane/fabdesk#install-fabplane
   to install it. Skip manual server registration and restart the host after PATH changes.
4. For shopping access, open `shopping_list_viewer` when available or call `shopping_list` (`action: "get"`) if listed.
   If signed out, direct the user to fabPlane Settings → Account. Never request credentials in chat.
