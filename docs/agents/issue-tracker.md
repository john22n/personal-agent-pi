# Issue tracker: GitHub

- Use GitHub Issues in `john22n/personal-agent-pi` for sanitized implementation tickets and public specifications. Use the `gh` CLI with an explicit `--repo john22n/personal-agent-pi` target where supported.
- This repository is public. Keep private specifications, personal preferences, real user data, credentials, hostnames, account/resource identifiers, and deployment details outside tracked files and GitHub content. Public examples use synthetic data.
- When a skill says to publish a specification or ticket, first present the sanitized contents for owner review. Obtain explicit publication approval before creating or updating GitHub content. Tracker selection and label-name approval alone do not authorize publication or label creation.
- Read an issue with `gh issue view <number> --repo john22n/personal-agent-pi --json number,title,body,labels,comments`. List issues with `gh issue list --repo john22n/personal-agent-pi --state open --json number,title,labels`.
- After publication approval, create issues with `gh issue create --repo john22n/personal-agent-pi --title "..." --body-file <reviewed-body-file>`.
- Use native GitHub issue dependencies for blocking relationships when available. Otherwise place `Blocked by: #<number>` at the start of the dependent issue. A ticket is startable only when every blocker is closed.
- Use native sub-issues for a parent/child breakdown when available. Otherwise link children from the parent and add `Part of #<number>` to each child.
- PRs as a request surface: no.
