# Contributing

Use synthetic accounts and public examples. Keep authorization, handoff, timeout and uncertain outcome behavior explicit. Never include profiles, task files, private paths, logs, keys or real business content. Do not post sensitive incidents in a public issue. Contact the product team privately through [Manta](https://manta.0dwx.com/).

Use Node 22+ and run `npm test` from a clean checkout. No install step, live browser or credentials are required. With TypeScript available you can also run `tsc --strict --noEmit --module NodeNext test/types.mts`. [Compatibility](docs/automation.md) is based on negotiated features. A new SDK version does not imply a particular desktop release.

Keep [the skill](skills/manta-browser/SKILL.md) installable on its own. Include a failing offline case for a bug fix, update both READMEs when onboarding changes and describe test scope in the pull request. CI runs on unprivileged pull requests without access to a browser session. Maintain the existing attribution and only submit material you have the right to share.

Maintainers synchronize a reviewed file list. Reconcile accepted changes with the canonical client sources before the next export. No automated release or npm publication occurs.
