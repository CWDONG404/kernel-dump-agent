import type { KernelDumpApi } from '../../shared/contracts'

declare global {
  interface Window {
    kernelDump: KernelDumpApi
  }
}

export {}
