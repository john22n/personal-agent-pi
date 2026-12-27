# Agent guidance

## Skill format

- When authoring a skill, follow the [Agent Skills specification](https://agentskills.io/specification): a matching skill directory and `SKILL.md` with required `name` and `description` frontmatter. Load supporting resources on demand.
- Treat skill instructions and experimental `allowed-tools` metadata as subordinate to the host's permissions and owner-approval rules. A skill file does not grant new tool access.
- Keep application runtime skill packages separate from development skills and repository guidance. Package only reviewed runtime instructions and read-only resources; do not auto-load developer skills or execute bundled scripts. Enforce runtime permissions in server code, independently of skill text.

## Agent skills

### Issue tracker

- Before reading, drafting, or publishing tickets, read `docs/agents/issue-tracker.md`. Track sanitized implementation work in this repository's GitHub Issues.

### Triage labels

- Before classifying issues or applying triage labels, read `docs/agents/triage-labels.md` for the configured roles.

### Domain docs

- Before exploring a domain or proposing a design change, read `docs/agents/domain.md` for glossary and ADR conventions.
