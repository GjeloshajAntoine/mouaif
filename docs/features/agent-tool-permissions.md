# Agent tool permissions

## Overview

A saved agent can ask before using a tool that the chat normally allows, or use a tool without the chat's ordinary approval prompt. These choices do not change the main chat or other agents.

## Usage

Open **Settings → Project → Agents**, then choose a named agent or **Default subagent**. Under **Tools**, tap a segment to change a group or expand it to set individual tools. Tap **?** for a reminder of what the modes do. The same control as project settings adds **Inherit** before **Off / Ask / Allow**. **Mixed** means the tools have different settings; no group segment is selected. Edits save automatically and apply to new runs.

| Mode | Effect |
| --- | --- |
| Inherit | Follow the parent's policy. With no agent override, use the live chat permission. |
| Off | Remove the tool from this agent and its descendants. |
| Ask | Request approval even if the chat normally allows the tool. A scoped approval still covers this run and its descendants. |
| Allow | Skip ordinary approval even when the chat would ask. |

Example: set **Shell** to Ask in the chat and Allow for a trusted build agent. The main chat still asks. Set `group_cli` separately under **mouaif**; it runs command batches and has its own permission.

An agent cannot restore a tool that its parent excluded or disabled. Mandatory approvals, hook decisions, sharing restrictions, and `ask_user` questions still apply. The agent's permission to **launch** another agent is separate from the tools that agent can use.

## Configure permissions through the agents API

Set `toolModes` when creating or updating an agent. For the default agent, use `PATCH /api/agents/_default`. Use exact native or composed MCP tool names. A PATCH replaces the entire map. Omit `toolModes` to keep existing overrides or send `"toolModes": {}` to clear them. Tool allowlists still restrict availability.

```json
{
  "toolModes": {
    "shell": "allow",
    "group_cli": "ask",
    "delete_chat": "off"
  }
}
```

Group Ask and Allow apply to the currently listed tools, not future MCP discoveries. With no discovered tools an MCP server offers only Inherit and Off. The default agent applies to unnamed launches, including one-off instructions. Named agents use their own configuration. Nested runs inherit the nearest explicit mode for each available tool. The dispatcher reads modes from saved settings, not model-supplied arguments. Changes to `agents` or `defaultAgent` through `update_settings` require user approval.
