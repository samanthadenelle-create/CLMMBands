# Verified overnight test addenda

Eight local Qwen base tasks were reviewed; 15 corrections were generated. Three proposals were accepted for independent implementation; five remained held. These are six actual additional synthetic tests written and rerun against frozen scratch candidates, not generated claims or live validation.

- Three reader tests: pre/post-commit disposable child crash; nonce replay after rolling window; pending crash budget cap/freeze. Run `node --test durable-regression.test.mjs` with existing pinned SDK dependencies available on sibling `standalone-reader-r2` or specify `CLMM_READER_REVIEW_ROOT`.
- Three UI tests: reported subset/contradictory flags/rounded edge; portfolio/Orca source independence and stale chart clearing; independent capital callback. Set `CLMM_R6_REVIEW_ROOT` to a reconstructed reviewed R6 scratch tree (not live or remote main), then use existing Python environment to run `python -B test_r6_addendum.py`. The R6 patch is an unapplied review artifact; the test requires its exact matching source and mock. No installation or deployment implied.

All six passed on the actual Mac, using synthetic fixtures and local loopback only; user wallet, provider, settings and execution paths were never accessed. No actual data restoration or production clearance.