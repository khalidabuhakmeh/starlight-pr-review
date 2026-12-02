---
title: Migration notes
description: Move from the previous release to the current one.
sidebar:
  order: 4
---

Follow these notes when you upgrade from the previous release.

1. Rename `classic` to `compat` in your config file.
2. Update scripts that call `sample run` to call `sample start`.
3. Remove the `--classic` flag from your scripts.
