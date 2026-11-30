# Glint

A photo enhancer that runs in the browser. It turns blurry photos into sharp HD ones, and no photo ever leaves the device.

## This website is static. 
It is made only of HTML, CSS and JavaScript files. There is no server code, no database, no build step and no account system, so it runs on any host that can serve files, including GitHub Pages.

<img width="2880" height="2046" alt="glint-home-full-page" src="https://github.com/user-attachments/assets/15c49221-dfba-49d0-b6c4-36c622bedf4b" />


## What it does

- **AI enhance.** One click removes blur, noise and compression marks with a restoration model that runs on the visitor's own device. Small photos are enlarged 2× or 4× on the way so the result reaches HD.
- **A choice of AI models.** Photo, Illustration and Fine texture, picked per photo. See [AI models](#ai-models) below.
- **Auto adjust.** Light, color and detail are set from each photo's own measurements as soon as it opens.
- **Manual control.** 18 sliders (light, color, detail, effects), a tone curve and a live RGB histogram.
- **13 looks.** Vivid, Portrait, Cinema, Neon, Noir and more, each with its own strength.
- **Crop, rotate, flip.** Free crop or fixed ratios such as 1:1, 4:5 and 16:9.
- **Before and after.** Drag the split line on the photo, or hold a key to see the original.
- **Batch work.** Open many photos, copy edits from one to the others, download everything as one ZIP.
- **Export.** JPG, PNG or WebP, with a quality setting and an optional size limit. Copy to clipboard also works.

<img width="2880" height="1800" alt="glint-editor" src="https://github.com/user-attachments/assets/f58eb1a3-654a-4546-ae6d-fe860a4eeb07" />

## AI models

The visitor picks the model in the **AI model** list on the Enhance tab, or on the Upscale tab once AI enhance is the method. The choice is kept per photo and is part of undo and redo.

| Model | Use it for | What to expect | Size |
| --- | --- | --- | --- |
| **Photo** (default) | Real photos | Removes blur, noise and compression marks | 2.5 MB |
| **Illustration** | Drawings, anime, logos, flat graphics | The cleanest lines and flattest color. On photos it looks painted. The fastest of the three | 1.3 MB |
| **Fine texture** | Small photos that are already sharp and clean | Keeps the most natural texture. Does not remove blur, exaggerates compression marks, and takes several times longer | 4.7 MB |

How the picker behaves:

- With AI enhance on, choosing another model redoes the photo with it right away.
- Results are kept, so switching back to a model already tried is instant.
- Each model is loaded only when it is first used.

<img width="1630" height="805" alt="glint-model-comparison" src="https://github.com/user-attachments/assets/dbf2fafb-11ac-4b6b-b7cc-fbfd33e070ec" />

## Folders

```
index.html                           the page
css/
  style.css                          all styles
js/
  engine.js                          the image engine: every pixel operation and AI enhance
  app.js                             the interface: everything you see and click
  sample-fallback.js                 text copy of the sample photos (see note below)
  model-fallback-photo.js            text copies of the three AI models (see note below),
  model-fallback-illustration.js       3.3 MB, 1.7 MB and 5.8 MB
  model-fallback-texture.js
  vendor/tf.min.js                   TensorFlow.js 4.11.0, 1.5 MB
assets/
  models/realesrgan-general/         the Photo model, with its license
  models/realesrgan-anime/           the Illustration model, with its license
  models/esrgan-texture/             the Fine texture model, with its license
  fonts/                             Plus Jakarta Sans and Tilt Neon, with their licenses
  sample-photo.jpg                   the blurred sample photo
  sample-ai.jpg                      its AI result, saved ahead of time for the home page demo
  screenshot-home.jpg                pictures used in this README
  screenshot-editor.jpg
  favicon.svg, chevron.svg
```

The whole site is about 21 MB, most of it the three models and their text copies. A visitor loads well under 1 MB to see the page. The AI library (1.5 MB) and a model (1.3 to 4.7 MB) load only when AI enhance is first used with that model.

**About the text copies.** A browser does not let a page read files when it is opened straight from a folder. For that case only, `js/sample-fallback.js` holds the sample photos as text and the three `js/model-fallback-*.js` files hold the AI models as text. On a website the page reads the real files in `assets/` and never loads the copies. If the site will only ever run from a web address, the three model copies can be deleted to save about 11 MB.

# How AI enhance works

1. The page measures how blurred the photo is, in pixels. It checks left to right and up and down separately, so camera shake is caught as well as soft focus.
2. A blurry photo is shrunk until its blur is about one pixel wide. This is the step that makes the difference: the model restores a slightly soft picture well and a very soft one poorly.
3. The chosen model redraws the picture at 4× that size, in tiles of 104 pixels with a 12 pixel margin so no seams show.
4. The result is resampled to the size asked for: the original size, 2× or 4×. When one pass cannot reach that size sharply, a second pass redraws the first result at the final size.

All of this runs in the browser through TensorFlow.js, on the device's graphics card when it has one.

## Limits

- **The model has to suit the picture.** Fine texture leaves a blurry photo blurry, and Illustration makes a photo look painted. Photo is the safe choice when unsure.
- **Speed depends on the device.** With a graphics card small photos take seconds and large ones can take minutes. Without graphics acceleration it still works, only much slower. A progress bar shows the time left and the run can be cancelled.
- **Heavy blur comes back as sharp edges and smooth surfaces.** Detail the blur destroyed, such as fur or skin texture, is redrawn and not recovered, so it can look painted at 100% zoom.
- **Small, very blurry faces can come out distorted.** That needs a dedicated face model, which is too large for a static site.
- **Photos above 3 megapixels are worked on at reduced size** during AI enhance, so very fine texture in an already sharp photo can come out smoother.
- **Largest output is 40 megapixels**, or 16 on iPhone and iPad.
- **Tested in Chromium**, the engine of Chrome and Edge. The site uses standard web features only, so other current browsers are expected to work.

## Changing things

There is no build step. Edit a file, reload the page.

- **AI models.** The list lives at the top of the AI section in `js/engine.js` (`MODELS`). Remove a line to drop a model, or reorder the lines to change the default, which is the first one. A new model needs its files in `assets/models/`, a line in that list, and code for its network type if it is not one of the two already there.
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

Photos are opened, edited and saved inside the browser. Nothing is uploaded. The page also asks no other server for anything: the fonts, the AI library and the AI models are all part of the site.

## Credits and licenses

| Part | Source | License |
| --- | --- | --- |
| Photo model | [Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN) `realesr-general-x4v3` by Xintao Wang, in the TensorFlow.js conversion from the npm package `@plotdb/upscaler` 0.0.5 | BSD 3-Clause, see `assets/models/realesrgan-general/LICENSE.txt` |
| Illustration model | [Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN) `realesr-animevideov3` by Xintao Wang, from the same npm package | BSD 3-Clause, see `assets/models/realesrgan-anime/LICENSE.txt` |
| Fine texture model | ESRGAN (GAN-trained) from the npm package `@upscalerjs/esrgan-legacy` 1.0.0, part of [UpscalerJS](https://upscalerjs.com) by Kevin Scott | MIT, see `assets/models/esrgan-texture/LICENSE.txt` |
| AI library | [TensorFlow.js](https://github.com/tensorflow/tfjs) 4.11.0 | Apache 2.0, see `js/vendor/LICENSE-tensorflowjs.txt` |
| Fonts | Plus Jakarta Sans and Tilt Neon | SIL Open Font License, see `assets/fonts/` |
| Sample photo | "Coffee cup" by Rachel Michetti, courtesy of Pikolo Espresso Bar, blurred on purpose for the demo | CC0, no copyright restrictions |

