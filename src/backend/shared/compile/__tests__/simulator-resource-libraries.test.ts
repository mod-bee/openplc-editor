import {
  type ResourceLibrary,
  simulatorPrecompiledResourceError,
  simulatorResourceUnits,
} from '../steps/simulator-resource-libraries'

const ARCHIVE = { path: 'src/cortex-m4/libDrv.a', content: 'AAAA', encoding: 'base64' as const }

const folder = (properties: string | null, files: ResourceLibrary['files']): ResourceLibrary => ({
  name: 'Drv',
  library: 'drv_lib',
  files: [...(properties === null ? [] : [{ path: 'library.properties', content: properties }]), ...files],
})

describe('simulatorPrecompiledResourceError', () => {
  it('accepts folders with no .a, and a .a arduino-cli would not link', () => {
    expect(simulatorPrecompiledResourceError([])).toBeNull()
    expect(simulatorPrecompiledResourceError([folder('name=Drv\n', [{ path: 'src/Drv.cpp', content: '' }])])).toBeNull()
    expect(simulatorPrecompiledResourceError([folder('name=Drv\n', [ARCHIVE])])).toBeNull()
    expect(simulatorPrecompiledResourceError([folder(null, [ARCHIVE])])).toBeNull()
  })

  it('refuses precompiled=true, whose .a holds code its sources do not', () => {
    const error = simulatorPrecompiledResourceError([
      folder('name=Drv\nprecompiled=true\n', [{ path: 'src/Drv.cpp', content: '' }, ARCHIVE]),
    ])
    expect(error).toContain('library "drv_lib"')
    expect(error).toContain('C/C++ library "Drv"')
    expect(error).toContain('src/cortex-m4/libDrv.a')
  })

  it('refuses precompiled=full only when no source stands in for the .a', () => {
    expect(simulatorPrecompiledResourceError([folder('precompiled = full\r\n', [ARCHIVE])])).toContain('drv_lib')
    expect(
      simulatorPrecompiledResourceError([folder('precompiled=full\n', [{ path: 'src/Drv.c', content: '' }, ARCHIVE])]),
    ).toBeNull()
  })
})

describe('simulatorResourceUnits', () => {
  it('compiles every C and C++ source under each folder src/, sorted, and puts each src/ on the include path', () => {
    const { units, includeFlags } = simulatorResourceUnits({
      'libraries/B/src/b.cpp': '',
      'libraries/B/src/util/crc.c': '',
      'libraries/B/src/b.h': '',
      'libraries/B/examples/demo.cpp': '',
      'libraries/B/library.properties': '',
      'libraries/A/src/a.h': '',
      'libraries/stray.cpp': '',
      'src/program.cpp': '',
    })
    expect(units).toEqual([
      { source: 'libraries/B/src/b.cpp', language: 'c++' },
      { source: 'libraries/B/src/util/crc.c', language: 'c' },
    ])
    expect(includeFlags).toEqual(['-Ilibraries/A/src', '-Ilibraries/B/src'])
  })
})
