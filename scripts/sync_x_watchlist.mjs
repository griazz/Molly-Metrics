name: Daily X Base Vault Sync

on:
  schedule:
    - cron: "23 */6 * * *"
  workflow_dispatch:

jobs:
  sync:
    runs-on: ubuntu-latest
    timeout-minutes: 25
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: "20"

      - name: Run X Watchlist Sync
        env:
          APPS_SCRIPT_URL: ${{ secrets.APPS_SCRIPT_URL }}
          MAX_AGE_HOURS: "168"
        run: node scripts/sync_x_watchlist.mjs
