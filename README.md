# CFD Projects dashboard · Physis PEB

The dashboard of the Physis PEB Performances Department's CFD log, published with GitHub Pages.

**This repository contains no project data.** The data is in a private repository (set in
[`config.js`](config.js)). The page reads and saves it in each visitor's browser, through the GitHub API, with
that visitor's own GitHub access token. Without a token that can access the private repository, the page shows
only a sign-in box.

## Files

```
index.html            the page
assets/css/style.css  look and feel (Physis colours)
assets/js/app.js      sign-in with a token, reading/saving the data through the GitHub API, the dashboard and its forms
assets/img/           Physis logo and favicon
config.js             which private repository (and branch) holds the data
.nojekyll             tells GitHub Pages to publish the files as they are
```

## Publish it (once)

**Settings → Pages → Build and deployment → Source: Deploy from a branch**, then choose branch `main` and folder
`/ (root)`, and click **Save**. After a minute or two the address appears at the top of that page.

## For team members

Open the site, open **How do I get a token?** and follow the steps, then paste the token and click **Connect**.
Your token stays in your browser and is sent only to GitHub. Tick *Remember me* only on your own devices. You can
cancel a token at any time in your GitHub settings (**Settings → Developer settings → Personal access tokens**).

Every change made on the page is saved as a commit in the private data repository, under your GitHub name.

Co-authored-by: Claude Opus 5.5
