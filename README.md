# Dream

A dream recorder in the browser, after Modem Works' Dream Recorder. Tell a dream by voice or text; Claude splits it into scenes, and G-Dream, our own text-to-video model trained from scratch, dreams each scene on your device. The film plays back through a concrete slab with a diffuser.

Live: https://dream.gzowo.fun

- **No account.** Every browser gets its own journal, kept on the server under an anonymous key stored in that browser.
- **G-Dream runs on your device**: onnxruntime-web on WebGPU (WebAssembly as fallback), a 77 MB download the first time, then cached. Model and training: [g-dream](https://github.com/JerzySukiennik/g-dream).
- **Server** (`worker/`): a Cloudflare Worker with D1 and KV. It writes the scenes with Claude, transcribes speech with Gemini, stores the clips the browser renders, serves the model files, and keeps daily limits per journal, per network and overall.
- **Looks**: Bez rozmycia (the film as it is), Czysty, Sen (default), Mgła, Mleczne szkło; concrete or graphite case.

```
index.html, css/, js/     the page, no build step
js/gdream.js              G-Dream in the browser: tokenizer, sampler, decoder, MP4
js/device.js              WebGL slab and diffuser
worker/src/index.mjs      API
worker/upload-model.mjs   puts a G-Dream export into KV (npm run model:remote)
```

Local copy: `npm run dev` in `worker/` (adds the LTX-2.5 Space as a second engine), and any static server for the page.
