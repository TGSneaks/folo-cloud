# folo-cloud

Cloud fetcher for a personal, self-hosted feed reader. A scheduled GitHub Actions workflow fetches public posts, ranks them and publishes them **encrypted** to GitHub Pages; the page decrypts them on the owner's device with a key that is never stored here.

- The follow list and the encryption key are repository secrets.
- Logs show counts only.
- Code: AGPL-3.0-only (see `LICENSE`).
