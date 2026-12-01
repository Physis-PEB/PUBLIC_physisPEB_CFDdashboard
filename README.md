# CFD Projects dashboard · Physis PEB

The dashboard of the Physis PEB Performance Department's CFD log, published with GitHub Pages.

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
view-access.js        view-only access for other departments (generated from the page; null = switched off)
.nojekyll             tells GitHub Pages to publish the files as they are
```

## Publishing a change

GitHub Pages lets browsers keep the files for up to 10 minutes. After changing `assets/css/style.css` or
`assets/js/app.js`, also change the version (`?v=…`) in the `<script>`/`<link>` lines of `index.html`, so that
browsers load the new files together instead of mixing a new page with an old script.

## Publish it (once)

**Settings → Pages → Build and deployment → Source: Deploy from a branch**, then choose branch `main` and folder
`/ (root)`, and click **Save**. After a minute or two the address appears at the top of that page.

## For team members

Open the site, open **How do I get a token?** and follow the steps, then paste the token and click **Connect**.
Your token stays in your browser and is sent only to GitHub. Tick *Remember me* only on your own devices. You can
cancel a token at any time in your GitHub settings (**Settings → Developer settings → Personal access tokens**).

Every change made on the page is saved as a commit in the private data repository, under your GitHub name.

When you create the token, give it **Contents: Read and write** and **Issues: Read and write** (the second one is
for *Questions and requests*). A token made before can get the Issues permission later: edit it in your GitHub settings.

## Questions and requests

The last row of the noticeboard on the home page. Anyone who can open the dashboard, view-only visitors included, can
ask a question about the results of a simulation, request data or a simulation, and reply. Their name is required.
Each question is a GitHub **issue** of the private data repository (each reply a comment on it), so nothing is added to
the data files. Team members in edit mode mark a question as done (the issue is closed) or remove it (closed as "not
planned"). Issues opened directly on GitHub are not shown: only those sent from the dashboard.

## View-only access for other departments

Colleagues who should see the dashboard but not change it sign in with a **password** instead of a token
(*View only* on the sign-in page). How it works: `view-access.js` holds a **read-only** fine-grained token of the
data repository, encrypted with that password (AES-256-GCM, key from PBKDF2-SHA256, 600 000 rounds). The password
decrypts the token in the viewer's browser; the page then shows no editing controls, and GitHub itself refuses any
change to the data made with that token. The token also has **Issues: Read and write**, so that viewers can post in
*Questions and requests*: with it they can open and comment issues of the data repository, but not change its files.

**Switch it on / change the password:** sign in with your token, click **View-only access** at the bottom of the page
and follow the three steps (the owner of the data repository creates a fine-grained token with only
*Contents: Read-only* and *Issues: Read and write*; the page refuses tokens that can change the data). Paste the generated text into `view-access.js` here
and commit. Viewers already signed in are asked for the new password.

**Switch it off at once:** delete the read-only token in the owner's GitHub settings, then put
`window.CFD_VIEW_ACCESS = null;` back in `view-access.js`.

Good to know: anyone with the password can read all project data, and `view-access.js` is public, so pick a
password that is hard to guess (at least 10 characters; a short sentence is ideal) and share it only with the
people who should see the data. The read-only token expires on the date chosen when it was created: generate
again with a new token before then.

