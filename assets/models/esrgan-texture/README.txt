ESRGAN model, GAN-trained (shown in the site as: Fine texture)

What it is
  A residual-in-residual dense network (RRDN) trained with a GAN loss, which makes it draw
  fine, natural-looking texture. It was trained on clean pictures made smaller, so it does
  not remove blur or noise. It always enlarges 4x.
  Stored as 8-bit quantized weights in TensorFlow.js layers format.

Where it comes from
  npm package @upscalerjs/esrgan-legacy 1.0.0 (models/gans), part of UpscalerJS.
  Copyright (c) 2022 Kevin Scott. MIT License, see LICENSE.txt
  Method: "ESRGAN: Enhanced Super-Resolution Generative Adversarial Networks",
  https://arxiv.org/abs/1809.00219

Files
  model.json             the layers and how they connect, and the index of the weights
  group1-shard1of1.bin   the weights
  js/model-fallback-texture.js is a text copy of both files. It is used only when
  index.html is opened straight from a folder, where a browser does not let a page read files.
