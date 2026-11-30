# Glint

A photo enhancer that runs in the browser. It turns blurry photos into sharp HD ones, and no photo ever leaves the device.

## This website is static. 
It is made only of HTML, CSS and JavaScript files. There is no server code, no database, no build step and no account system, so it runs on any host that can serve files, including GitHub Pages.

<img width="2880" height="2046" alt="glint-home-full-page" src="https://github.com/user-attachments/assets/15c49221-dfba-49d0-b6c4-36c622bedf4b" />


## What it does

- **AI enhance.** One click removes blur, noise and compression marks with a restoration model that runs on the visitor's own device. Small photos are enlarged 2× or 4× on the way so the result reaches HD.
- **Auto adjust.** Light, color and detail are set from each photo's own measurements as soon as it opens.
- **Manual control.** 18 sliders (light, color, detail, effects), a tone curve and a live RGB histogram.
- **13 looks.** Vivid, Portrait, Cinema, Neon, Noir and more, each with its own strength.
- **Crop, rotate, flip.** Free crop or fixed ratios such as 1:1, 4:5 and 16:9.
- **Before and after.** Drag the split line on the photo, or hold a key to see the original.
- **Batch work.** Open many photos, copy edits from one to the others, download everything as one ZIP.
- **Export.** JPG, PNG or WebP, with a quality setting and an optional size limit. Copy to clipboard also works.

<img width="2880" height="1800" alt="glint-editor" src="https://github.com/user-attachments/assets/f58eb1a3-654a-4546-ae6d-fe860a4eeb07" />


## Put it on GitHub Pages

1. Create a new repository on GitHub.
2. Upload everything in this folder to the top level of the repository. `index.html` must sit at the top, next to the `css`, `js` and `assets` folders.
3. In the repository, open **Settings**, then **Pages**.
4. Under **Build and deployment**, set **Source** to **Deploy from a branch**. Choose the `main` branch and the `/ (root)` folder, then press **Save**.
5. After a minute or two the site is live at `https://<your-username>.github.io/<repository-name>/`.

Nothing has to be installed or built. To update the site later, replace the files in the repository.

## Run it on your computer

Double-click `index.html`. Everything works from a folder, including AI enhance, and no internet connection is needed.

## Folders

```
index.html                           the page
css/
  style.css                          all styles
js/
  engine.js                          the image engine: every pixel operation and AI enhance
  app.js                             the interface: everything you see and click
  sample-fallback.js                 text copy of the sample photos (see note below)
  model-fallback.js                  text copy of the AI model (see note below), 3.3 MB
  vendor/tf.min.js                   TensorFlow.js 4.11.0, 1.5 MB
assets/
  models/realesrgan-general/         the AI model, 2.5 MB, with its license
  fonts/                             Plus Jakarta Sans and Tilt Neon, with their licenses
  sample-photo.jpg                   the blurred sample photo
  sample-ai.jpg                      its AI result, saved ahead of time for the home page demo
  screenshot-home.jpg                pictures used in this README
  screenshot-editor.jpg
  favicon.svg, chevron.svg
```

The whole site is about 8 MB. A visitor loads well under 1 MB to see the page. The AI library and model (about 4 MB) load only the first time AI enhance is used.

**About the two text copies.** A browser does not let a page read files when it is opened straight from a folder. For that case only, `js/sample-fallback.js` and `js/model-fallback.js` hold the sample photos and the AI model as text. On a website the page reads the real files in `assets/` and never loads the copies.

## How AI enhance works

1. The page measures how blurred the photo is, in pixels. It checks left to right and up and down separately, so camera shake is caught as well as soft focus.
2. A blurry photo is shrunk until its blur is about one pixel wide. This is the step that makes the difference: the model restores a slightly soft picture well and a very soft one poorly.
3. The model (Real-ESRGAN, the compact "general" version) redraws the picture at 4× that size, in tiles of 104 pixels with a 12 pixel margin so no seams show.
4. The result is resampled to the size asked for: the original size, 2× or 4×. When one pass cannot reach that size sharply, a second pass redraws the first result at the final size.

All of this runs in the browser through TensorFlow.js, on the device's graphics card when it has one.

## Limits

- **Speed depends on the device.** With a graphics card small photos take seconds and large ones can take minutes. Without graphics acceleration it still works, only much slower. A progress bar shows the time left and the run can be cancelled.
- **Heavy blur comes back as sharp edges and smooth surfaces.** Detail the blur destroyed, such as fur or skin texture, is redrawn and not recovered, so it can look painted at 100% zoom.
- **Small, very blurry faces can come out distorted.** That needs a dedicated face model, which is too large for a static site.
- **Photos above 3 megapixels are worked on at reduced size** during AI enhance, so very fine texture in an already sharp photo can come out smoother.
- **Largest output is 40 megapixels**, or 16 on iPhone and iPad.
- **Tested in Chromium**, the engine of Chrome and Edge. The site uses standard web features only, so other current browsers are expected to work.

## Changing things

There is no build step. Edit a file, reload the page.

- **Sample photo.** Replace `assets/sample-photo.jpg` and `assets/sample-ai.jpg`. The saved AI result must be exactly 2× the size of the sample photo, otherwise the home page falls back to a plain resize. The text copies in `js/sample-fallback.js` only matter when the page is opened from a folder.
- **Keyboard shortcuts.** The `?` button in the editor lists them.

| Keys | Action |
| --- | --- |
| `Ctrl` `Z` | Undo |
| `Ctrl` `Shift` `Z` | Redo |
| `\` | Hold to see the original |
| `S` | Split view on or off |
| `0` `1` | Fit to screen, 100% |
| `+` `-` | Zoom in, zoom out |
| `[` `]` | Previous photo, next photo |
| `Ctrl` `S` | Download photo |
| `Ctrl` `O` | Open photos |

## Privacy

Photos are opened, edited and saved inside the browser. Nothing is uploaded. The page also asks no other server for anything: the fonts, the AI library and the AI model are all part of the site.

## Credits and licenses

| Part | Source | License |
| --- | --- | --- |
| AI model | [Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN) `realesr-general-x4v3` by Xintao Wang, in the TensorFlow.js conversion from the npm package `@plotdb/upscaler` 0.0.5 | BSD 3-Clause, see `assets/models/realesrgan-general/LICENSE.txt` |
| AI library | [TensorFlow.js](https://github.com/tensorflow/tfjs) 4.11.0 | Apache 2.0, see `js/vendor/LICENSE-tensorflowjs.txt` |
| Fonts | Plus Jakarta Sans and Tilt Neon | SIL Open Font License, see `assets/fonts/` |
| Sample photo | "Coffee cup" by Rachel Michetti, courtesy of Pikolo Espresso Bar, blurred on purpose for the demo | CC0, no copyright restrictions |
