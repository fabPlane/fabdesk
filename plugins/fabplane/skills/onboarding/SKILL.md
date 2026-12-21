---
name: onboarding
description: Check the fabPlane connection, open the Boards view and check shopping access when the user chooses Set up or asks for onboarding.
---

# Set up fabPlane

1. If listed, call `board_viewer` with `{}` to open fabPlane Boards and list projects.
   Otherwise use `project_status` with the known project ID, name or absolute path.
   If no project is selected, ask which project to use. A missing project or viewer
   does not mean the server is offline.
2. If the `fabdesk` server is unreachable, point the user to https://fabplane.com to install
   the desktop app. Run `fabdesk-core install-cli` once and put `~/.local/bin` on PATH.
   On Windows, add the app's `resources\core` folder to PATH instead. Restart the host.
3. Once a project is selected, use `project_status` to report its KiCad and router
   availability. Explain any missing dependency relevant to the user's task.
4. Resume an interrupted task. If the user wants shopping access, open `shopping_list_viewer`
   when available or use `shopping_list` with action `get` if listed. If disconnected,
   direct the user to fabPlane Settings → Account. Never request credentials in chat.
