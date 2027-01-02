<p align="center">
  <img src="logo33%25.png" alt="noullama logo">
</p>

<h1 align="center">Noullama</h1>

<p align="center"><a href="https://noullama.dev">noullama.dev</a></p>
<p align="center">A local workbench and API for decision models using llama.cpp</p>

---

Decision models answer structured questions about content, they don't chat.

For example, they can decide which team should handle a request or whether it asks for a refund.

Noullama brings these models to your machine.

Download models from Hugging Face and llama.cpp builds from GitHub, then try your questions in the Playground or connect your own code through the local API and Python client.
An optional browser interface is also available.

Run multiple models on your CPU, GPU, or across a bunch of GPUs.

**Beta · Linux x86-64 only**

## Contents

- [Install](#install)
- [Getting started](#getting-started)
- [Using the app](#using-the-app)
  - [Playground](#playground)
  - [Models and Library](#models-and-library)
  - [Hub](#hub)
  - [Loading](#loading)
  - [Runtime](#runtime)
  - [Images and MTP](#images-and-mtp)
  - [Decision modes](#decision-modes)
- [Local API](#local-api)
- [Browser interface](#browser-interface)
- [Python client](#python-client)
- [Safety checks](#safety-checks)
  - [Memory protection](#memory-protection)
  - [Model-file checks](#model-file-checks)
- [Running in the background](#running-in-the-background)
- [Updates](#updates)
- [Where files live](#where-files-live)
- [Building from source](#building-from-source)
- [Limits](#limits)
- [License](#license)

## Install

```sh
curl -fsSL https://noullama.dev/install.sh | sh
```

The script:

- picks the `.deb` or `.rpm` for your package manager (apt, dnf or zypper)
- downloads it from the [latest release](https://github.com/Noullama/noullama/releases/latest)
- refuses to install unless it matches the SHA-256 GitHub publishes
- installs it with `sudo`, or tells you when you're already up to date

To install a package by hand, see the [download page](https://noullama.dev/download/).

## Getting started

Follow the [quickstart](https://noullama.dev/docs/quickstart/) to install the dependencies, load a model, run a decision and call the local API.

## Using the app

### Playground

Try questions against a loaded model using text or JSON as the state. Questions can choose an option (`choice`), answer yes or no (`noul`), or score against a scale (`score`). Save a preset to keep a setup across restarts.

#### Keep context

Keep context lets a model use its earlier decisions. Each loaded model has its own history, which is held in memory and cleared when the model is ejected or reloaded, or the setting is turned off.

See [Playground and presets](https://noullama.dev/docs/playground/) for question formats, results and context.

### Models and Library

**Models** lists local GGUF files and their capabilities. **Library** manages `models.yml`, including model names, aliases and optional projector or MTP files. Library edits must be saved; backups are kept and invalid files are not overwritten.

See [Models and downloads](https://noullama.dev/docs/models/) and [Library and models.yml](https://noullama.dev/docs/library/).

### Hub

Find and download decision models from Hugging Face. Downloads use the [Hugging Face CLI](https://huggingface.co/docs/huggingface_hub/guides/cli); public models need no login, while gated models require access and a token.

See [Models and downloads](https://noullama.dev/docs/models/) for search, authentication and download options.

### Loading

Choose a model, its hardware and runtime in **Loading**. You can run multiple instances, including instances of the same model. Each runs in its own process and keeps the settings it started with; reload it to apply changes.

The memory-fit badge is an estimate, not a compatibility check. If loading fails, check the error panel or Runtime activity log.

### Runtime

Noullama needs a llama.cpp build. Download an official build for your backend in **Runtime**, or select your own. Runtime settings apply to the next load after saving. Downloaded builds can update automatically; builds outside Noullama's runtime folder are not changed.

See [Runtime](https://noullama.dev/docs/runtime/) for builds, devices, loading and automatic updates.

### Images and MTP

Images require a compatible model and its matching projector (`mmproj`). Enable the projector when loading the model, then add images in Playground or through the API. See [Images and vision](https://noullama.dev/docs/images/) for setup, formats and limits.

Multi-token prediction (MTP) can speed up supported models when enabled in Loading. It requires a compatible llama.cpp build and may use a separate MTP head. See [Runtime](https://noullama.dev/docs/runtime/) for details.

### Decision modes

**Decision mode** in Loading sets how answers are read:

| Mode | How it works |
| --- | --- |
| **Built-in** | The model and llama.cpp answer decisions themselves (`/v1/systemone`). Needs a decision GGUF and a compatible build. |
| **Non-native model** | For models without built-in decision support. Noullama builds the prompt and reads the probability of each answer label. Text only. |
| **Auto** (default) | Recommended. Non-native model when the model needs it, otherwise Built-in. |

Both modes return the same response shape. They count `score` and `confidence` differently, though: Built-in gives the most likely level, and Non-native model a weighted average. A non-native request can set its own temperature with `"winnow": {"temperature": 1.2}`.

## Local API

Your code can send decisions to loaded models over HTTP. The default address is `http://127.0.0.1:11435`; the **Local API** tab shows the actual address. Access is local to your machine, and you can require an API key in Settings.

Use `/v1/systemone` for decisions or `/v1/chat/completions` for the OpenAI-compatible decision adapter. The adapter is not a chat API. Each loaded model handles one request at a time.

See the [quickstart](https://noullama.dev/docs/quickstart/#connect) for an example request and the [Local API guide](https://noullama.dev/docs/api/) for endpoints, model names, authentication and limits.

## Browser interface

Use the Noullama interface in a browser at the local API's address.

1. In the **Settings** tab, under **Browser interface**, set a username and password, then turn it on.
2. Open the address shown in the panel and sign in.

- It shares the Local API's port and listener: this machine only, never the network. The `/v1/` API above is unchanged and does not need this password.
- Turning it off or removing the password immediately locks open browser sessions and disables access to the interface. The password is stored as an Argon2id hash.
- A signed-in browser session can access settings, models, downloads and API keys. Use a strong, unique password and keep it private.
- Everything works as in the desktop app — Playground, loading, Hub, Library, settings — except a few desktop-only actions: the file picker (type the path instead), opening folders or `models.yml` in your editor, quitting Noullama, installing app updates, and changing the browser sign-in itself.
- Running from source with `npm run desktop`: run `npm run build` once first so the browser gets a current frontend. Packaged builds embed it, so there's nothing to do there.

## Python client

Ask a loaded model questions from Python. Python 3.10+, no dependencies.

```sh
python -m pip install noullama
```

```python
from noullama import Client, Noul

nl = Client()
decision = nl.decide(
    model="any-available",
    state="Please refund my payment.",
    questions={"refund": Noul(instructions="Is this a refund request?")},
)

answer = decision["refund"]
print(answer.value)  # 0.97: the chance the answer is yes
```

The [Python client guide](python/README.md) covers question types, answers, API keys and errors. The package is on [PyPI](https://pypi.org/project/noullama/).

## Safety checks

### Memory protection

Memory protection is on by default. Noullama refuses loads that clearly won't fit and may eject a model if the system is critically low on memory and stalling. **Allow force fit** in Settings disables these protections. Estimates cannot catch everything, so a model can still run out of memory.

See [Memory protection](https://noullama.dev/docs/memory/) for how estimates, checks and ejection work.

### Model-file checks

Noullama can check model files with SHA-256 before loading to catch accidental changes. The default hashes each file once and rechecks it when it changes. If you intentionally replace a file, accept its new hash in Library. These checks are not a security boundary.

See [Library and models.yml](https://noullama.dev/docs/library/) for the available check modes.

## Running in the background

- With a system tray, closing the window keeps models, downloads and the API running. **Open Noullama** in the tray brings it back.
- **Exit application UI** in the tray menu goes further: it closes the desktop window entirely — WebKit process and its memory included — while models, downloads, the API and the [browser interface](#browser-interface) keep running. **Open Noullama** rebuilds the window.
- **Quit Noullama**, in the tray or sidebar, asks first. Quitting stops the API, every model and any downloads.
- On Linux the tray needs an AppIndicator library and a tray host. GNOME may need an AppIndicator extension. Without one, closing the window asks whether to quit.

## Updates

Installed `.deb` and `.rpm` packages can check for and install app updates from the **Updates** tab. Builds from source must be updated by hand. Automatic checks do not install updates on their own.

See [Updates](https://noullama.dev/docs/updates/) for installation, pre-releases and update limits.

## Where files live

Everything is under `~/.local/share/dev.noullama.desktop`:

| Path | Holds |
| --- | --- |
| `settings.json` | settings |
| `web-ui.json` | browser-interface sign-in (on/off, username, Argon2id password hash — not the password itself) |
| `models.yml` | the model library |
| `backups/models/` | models.yml backups |
| `presets.json` | saved Playground presets |
| `runtimes/` | downloaded llama.cpp builds |
| `models/` | downloaded models, unless you set another download folder |

Model files added from elsewhere stay where they are.

## Building from source

You need:

- Node.js 24+, npm, and a stable Rust toolchain
- GTK 3, WebKitGTK 4.1 and the other [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/#linux)

```sh
git clone https://github.com/Noullama/noullama.git
cd noullama
npm ci
npm run desktop          # run in development
npm run desktop:build    # release build: src-tauri/target/release/noullama, plus .deb and .rpm
```

`npm run dev` alone opens an interface preview without the backend.

**Tests:**

```sh
npm test
cargo test --manifest-path src-tauri/Cargo.toml -- --test-threads=1
```

<details>
<summary>Tests with a real model</summary>

These are skipped by default. Set absolute paths in `NOULLAMA_TEST_MODEL` and `NOULLAMA_TEST_RUNTIME`, optionally `NOULLAMA_TEST_GPU_LAYERS=99`, then:

```sh
cargo test --manifest-path src-tauri/Cargo.toml \
  real_runtime_native_and_openai_requests -- --ignored --nocapture
```

`real_runtime_two_models_route_by_alias_and_eject_one` also needs a second model in `NOULLAMA_TEST_MODEL_2` (optionally `NOULLAMA_TEST_GPU_LAYERS_2`).

</details>

## Limits

- Linux x86-64 only (`.deb` and `.rpm`); no macOS or Windows builds.
- llama.cpp isn't bundled. Download it in Runtime or use your own build.
- A memory-fit badge is an estimate, not a promise the model will run.
- Each loaded model answers one request at a time.
- Question types are `choice`, `noul` and `score` only.
- The OpenAI-compatible endpoint is a decision adapter, not a chat API.
- Playground input is kept only in saved presets, and Keep context is lost on restart.
- The browser interface is localhost-only and off until you set a password for it in **Settings**; the desktop-only actions listed under [Browser interface](#browser-interface) aren't available in a browser.

[Report a bug](https://github.com/Noullama/noullama/issues/new?template=bug_report.md) or [request a feature](https://github.com/Noullama/noullama/issues/new?template=feature_request.md).

## License

Noullama is licensed under the [GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`). The Python client in `python/` is MIT-licensed. See also the [trademark policy](TRADEMARK.md). Copyright (C) 2026-2027 parasite6.
