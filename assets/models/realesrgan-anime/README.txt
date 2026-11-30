Real-ESRGAN "realesr-animevideov3" model (shown in the site as: Illustration)

What it is
  A compact network (SRVGGNetCompact, 16 inner layers) trained on anime and drawn material.
  It gives clean lines and flat color and always enlarges 4x.
  Stored as 16-bit floats in TensorFlow.js format.

Where it comes from
  Original model: https://github.com/xinntao/Real-ESRGAN
  Copyright (c) 2021, Xintao Wang. BSD 3-Clause License, see LICENSE.txt
  Converted files: npm package @plotdb/upscaler 0.0.5 (models/realesrgan/anime_fast-64),
  which states the converted models keep the license of the original weights.

Files
  model.json             layer list and the index of the weights
  group1-shard1of1.bin   the weights
  js/model-fallback-illustration.js is a text copy of both files. It is used only when
  index.html is opened straight from a folder, where a browser does not let a page read files.
