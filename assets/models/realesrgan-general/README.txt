Real-ESRGAN "realesr-general-x4v3" image restoration model (shown in the site as: Photo)

What it is
  A compact network (SRVGGNetCompact) trained to repair real-world photo damage:
  blur, noise and compression artifacts. It always enlarges 4x.
  This copy is the general model blended half and half with its denoising variant
  (realesr-general-wdn-x4v3), stored as 16-bit floats in TensorFlow.js format.

Where it comes from
  Original model: https://github.com/xinntao/Real-ESRGAN
  Copyright (c) 2021, Xintao Wang. BSD 3-Clause License, see LICENSE.txt
  Converted files: npm package @plotdb/upscaler 0.0.5 (models/realesrgan/general_fast-64),
  which states the converted models keep the license of the original weights.

Files
  model.json             layer list and the index of the weights
  group1-shard1of1.bin   the weights
  The site reads the weights and runs the layers itself (js/engine.js), so photos of any
  size can be processed in tiles.
  js/model-fallback-photo.js is a text copy of both files. It is used only when index.html is
  opened straight from a folder, where a browser does not let a page read files.
