# Where Nova's research reads

Nova's weekly research (`src/improve.ts`) reads only these sources when it looks for ways to improve itself. It reads them for methods and evidence it can check against its own code, never for claims to repeat. Every item it adds to `docs/trust-backlog.md` cites the page and the sentence it rests on. The owner can add or remove sources here, and the next research reads this file as it stands.

## First-party: Anthropic

These cover how Claude, Claude Code and the Agent SDK are meant to be used, and what changed.

- Claude Code's documentation: https://code.claude.com/docs/en/overview
- The Claude Agent SDK's documentation: https://code.claude.com/docs/en/agent-sdk/overview
- Prompt engineering, tool use and evaluations: https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/overview, https://platform.claude.com/docs/en/agents-and-tools/tool-use/overview, https://platform.claude.com/docs/en/test-and-evaluate/develop-tests
- Anthropic's engineering writing on agents, tools, context and evaluations: https://www.anthropic.com/engineering
- Anthropic's research: https://www.anthropic.com/research
- What changed in Claude Code: https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md
- What changed in the TypeScript Agent SDK Nova runs on: https://github.com/anthropics/claude-agent-sdk-typescript/releases

## The services Nova acts on

Official documentation only.

- GitHub: https://docs.github.com/en/rest and https://cli.github.com/manual/
- Linear's MCP server: https://linear.app/docs/mcp
- The Model Context Protocol: https://modelcontextprotocol.io/specification

## Research on coding agents and their evaluation

Papers from established labs and universities, read for their methods and measured results: how agents are evaluated, why they fail, and what measurably helps. A claim counts only when the paper measured it. Use the paper's own page (arXiv or the venue's), for example:

- SWE-bench and its successors, on evaluating coding agents on real repository issues: https://www.swebench.com
- arXiv's software engineering and AI listings, filtered to coding agents and agent evaluation: https://arxiv.org/list/cs.SE/recent

## Not sources

Social media, personal blogs, vendor marketing, aggregators and newsletters (the newsletter tab included) are never a source for a change. They may point to a first-party page, and that page is what gets read and cited.
