#!/usr/bin/env node
// Minimal standalone DSH ACP profile launcher for headless sandbox VMs.
// Boots any DSH profile (dsh.profile.bundles + cordis.patch.yml + plugins) using @deepseek-ai/dsh-app-boot
// without pulling in the full desktop/web @deepseek-ai/dsh meta-package (LibreOffice WASM, Sherpa ONNX, Web UI).
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PluginPackages,
  boot,
  createRuntimeResolution,
  installFailLoud,
  loadLayeredEnv,
  loadOverlayPatches,
  loadProfile,
  readProfilePatches,
  reportSkippedBundles,
} from '@deepseek-ai/dsh-app-boot'
import { provideCmdline } from '@deepseek-ai/dsh-cmdline'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { installProxyFromEnvironment } from '@deepseek-ai/dsh-http-proxy'
import { DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'

const NAME = 'dsh'
const INSTALL_ANCHOR = fileURLToPath(new URL('../package.json', import.meta.url))
const PROFILE_ROOT_FILENAME = 'cordis.yml'
const PROFILE_ROOT_CONFIG = '# dsh profile root — composed from bundles and cordis.patch.yml.\n[]\n'
const SHUTDOWN_TIMEOUT_MS = 5000

const argv = process.argv.slice(2)
if (argv.includes('-V') || argv.includes('--version')) {
  const pkg = JSON.parse(readFileSync(INSTALL_ANCHOR, 'utf8'))
  console.log(String(pkg.version || '0.0.0'))
  process.exit(0)
}

let profileName = 'acp'
const patchFiles = []
const appArgs = []
for (let i = 0; i < argv.length; i++) {
  const token = argv[i]
  if (token === '--profile' && i + 1 < argv.length) {
    profileName = argv[++i]
  } else if (token.startsWith('--profile=')) {
    profileName = token.slice('--profile='.length)
  } else if (token === '--patch' && i + 1 < argv.length) {
    patchFiles.push(argv[++i])
  } else if (token.startsWith('--patch=')) {
    patchFiles.push(token.slice('--patch='.length))
  } else {
    appArgs.push(token)
  }
}

const environment = loadLayeredEnv(NAME)
const disposeProxy = await installProxyFromEnvironment(environment, message => {
  process.stderr.write(`${NAME}: ${message}\n`)
})

const app = { current: undefined }
let disposal
const dispose = () => (disposal ??= (async () => {
  const failures = []
  for (const release of [() => app.current?.fiber.dispose(), disposeProxy]) {
    try { await release() } catch (error) { failures.push(error) }
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, 'dsh: profile cleanup failed')
})())

let shutdownPending
let shutdownTimer
const shutdown = (code, forceAfterDispose = false) => {
  if (shutdownPending) {
    if (!forceAfterDispose) return shutdownPending
    clearTimeout(shutdownTimer)
    process.exit(code)
  }
  shutdownTimer = setTimeout(() => process.exit(code), SHUTDOWN_TIMEOUT_MS)
  shutdownPending = Promise.resolve().then(dispose).then(
    () => {
      clearTimeout(shutdownTimer)
      if (forceAfterDispose) process.exit(code)
      process.exitCode = code
    },
    () => {
      clearTimeout(shutdownTimer)
      process.exit(code)
    },
  )
  return shutdownPending
}

const signalShutdown = new AbortController()
for (const [signal, code] of [['SIGTERM', 0], ['SIGINT', 130]]) {
  process.on(signal, () => {
    signalShutdown.abort()
    void shutdown(code, true)
  })
}

let ready = false
const readyListeners = new Set()
const readyService = {
  onReady(listener) {
    if (ready) { listener(); return () => {} }
    readyListeners.add(listener)
    return () => { readyListeners.delete(listener) }
  },
}

try {
  const profile = loadProfile(NAME, profileName, INSTALL_ANCHOR, undefined, { userLayer: true })
  reportSkippedBundles(NAME, profile)
  writeFileSync(join(profile.dir, PROFILE_ROOT_FILENAME), PROFILE_ROOT_CONFIG)
  const resolution = await createRuntimeResolution({ installAnchor: INSTALL_ANCHOR, profile })
  const overlays = patchFiles.flatMap(file => loadOverlayPatches(NAME, resolve(file)))
  installFailLoud(NAME, process, async () => { await app.current?.fiber.dispose() })
  const rootConfig = join(profile.dir, PROFILE_ROOT_FILENAME)
  const profileContext = {
    name: profileName,
    dir: profile.dir,
    patchPath: profile.patchPath,
    installAnchor: INSTALL_ANCHOR,
    startedBundles: profile.layers.map(layer => layer.packageName),
    cwd: process.cwd(),
    home: resolveDshHome(),
    overlays,
    telemetryDisabledEnv: process.env.DSH_TELEMETRY_DISABLED,
  }
  const ctx = await boot(NAME, rootConfig, readProfilePatches(NAME, profileContext, profile), async hostCtx => {
    app.current = hostCtx
    hostCtx.provide('profileContext', profileContext)
    hostCtx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, environment)
    await hostCtx.plugin(PluginPackages, { resolution })
    provideCmdline(hostCtx, {
      args: appArgs,
      exit: code => { void shutdown(code, false) },
      ready: readyService,
    })
  })
  app.current = ctx
  if (!signalShutdown.signal.aborted && ctx.fiber.state === 2 && ctx.get('loader') !== undefined) {
    ready = true
    for (const listener of readyListeners) listener()
    readyListeners.clear()
  }
} catch (error) {
  try { await dispose() } catch {}
  console.error(error)
  process.exit(1)
}
