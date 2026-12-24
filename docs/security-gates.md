# Repository security gates

AgentXRay uses three repository gates.

## Current public code

`npm run security:privacy:refs` scans the latest local and fetched `origin/*` branch trees. It rejects personal home paths, known real session identifiers, long Feishu identifiers and credential-like values. Synthetic values must use markers such as `example`, `fixture`, `fake`, `test` or `redacted`.

The scan does not rewrite history. Existing history that was already published must be handled separately because changing commit IDs affects every clone and pull request based on those commits.

## Before commit and push

Run `npm run hooks:install` once in a clone. The versioned hooks then run the privacy scan before every commit and the privacy scan plus Biome before every push. Set `AXR_SKIP_PUSH_CHECKS=1` only for an explicitly documented emergency push.

## GitHub checks

The security workflow runs privacy scanning, dependency audits, CodeQL and Scorecard on pull requests and branch pushes. A finding blocks the workflow until the content is replaced with synthetic data or the rule is reviewed.
