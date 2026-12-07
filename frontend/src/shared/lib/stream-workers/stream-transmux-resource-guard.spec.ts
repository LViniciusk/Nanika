import { BoxParser } from 'mp4box';
import { describe, expect, it } from 'vitest';
import {
  createMp4ResourceGuard,
  type Mp4ResourceGuardOptions,
} from './stream-transmux-resource-guard';

type Bytes = Uint8Array<ArrayBuffer>;

const view32 = (value: number): Bytes => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
};

function join(...parts: Bytes[]): Bytes {
  const result = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

function box(type: string, payload: Bytes = new Uint8Array()): Bytes {
  return join(
    view32(payload.byteLength + 8),
    new Uint8Array([...type].map((character) => character.charCodeAt(0) & 0xff)),
    payload,
  );
}

function ftyp(): Bytes {
  return box('ftyp', join(new TextEncoder().encode('isom'), view32(0)));
}

function fullBox(type: string, payload: Bytes = new Uint8Array(), version = 0, flags = 0): Bytes {
  const header = new Uint8Array(4);
  header[0] = version;
  header[1] = (flags >>> 16) & 0xff;
  header[2] = (flags >>> 8) & 0xff;
  header[3] = flags & 0xff;
  return box(type, join(header, payload));
}

function handlerPayload(handler: string, name = new Uint8Array(), version = 0, flags = 0): Bytes {
  const payload = new Uint8Array(24 + name.byteLength);
  payload[0] = version;
  payload[1] = (flags >>> 16) & 0xff;
  payload[2] = (flags >>> 8) & 0xff;
  payload[3] = flags & 0xff;
  payload.set(new TextEncoder().encode(handler), 8);
  payload.set(name, 24);
  return payload;
}

function largeSizeBox(bytes: Bytes): Bytes {
  const result = new Uint8Array(bytes.byteLength + 8);
  const view = new DataView(result.buffer);
  view.setUint32(0, 1);
  result.set(bytes.subarray(4, 8), 4);
  view.setBigUint64(8, BigInt(result.byteLength));
  result.set(bytes.subarray(8), 16);
  return result;
}

function stsz(count: number, fixedSize = 1, declaredTableBytes?: number): Bytes {
  const payload = join(view32(fixedSize), view32(count));
  if (fixedSize === 0) {
    const table = new Uint8Array(declaredTableBytes ?? count * 4);
    return fullBox('stsz', join(payload, table));
  }
  return fullBox('stsz', payload);
}

function stz2(count: number, fieldSize = 4): Bytes {
  const fixed = new Uint8Array(8);
  fixed[3] = fieldSize;
  new DataView(fixed.buffer).setUint32(4, count);
  return fullBox('stz2', join(fixed, new Uint8Array(Math.ceil((count * fieldSize) / 8))));
}

function track(
  id: number,
  samples: Bytes,
  handler: 'vide' | 'soun' | 'meta' = 'vide',
  entryChildren: Bytes = new Uint8Array(),
  minfChildren: Bytes = new Uint8Array(),
  mdiaChildren: Bytes = new Uint8Array(),
  sampleEntryType = handler === 'soun' ? 'mp4a' : 'avc1',
  hdlrBoxOverride?: Bytes,
): Bytes {
  const tkhd = new Uint8Array(20);
  new DataView(tkhd.buffer).setUint32(8, id);
  const hdlr = new Uint8Array(24);
  hdlr.set(new TextEncoder().encode(handler), 8);
  const entry = box(
    sampleEntryType,
    join(
      new Uint8Array(sampleEntryType === 'avc1' ? 78 : sampleEntryType === 'mp4a' ? 28 : 0),
      entryChildren,
    ),
  );
  const stbl = box('stbl', join(fullBox('stsd', join(view32(1), entry)), samples));
  const minf = box(
    'minf',
    join(box(handler === 'soun' ? 'smhd' : 'vmhd', new Uint8Array(8)), minfChildren, stbl),
  );
  const mdia = box('mdia', join(hdlrBoxOverride ?? box('hdlr', hdlr), mdiaChildren, minf));
  return box('trak', join(fullBox('tkhd', tkhd), mdia));
}

function moov(
  samples: Bytes[],
  ids = samples.map((_, index) => index + 1),
  fragmented = false,
  handlers?: ('vide' | 'soun' | 'meta')[],
  entryChildren = new Uint8Array(),
  minfChildren = new Uint8Array(),
  mdiaChildren = new Uint8Array(),
  sampleEntryTypes?: string[],
  hdlrBoxes?: Bytes[],
): Bytes {
  const tracks = samples.map((table, index) =>
    track(
      ids[index]!,
      table,
      handlers?.[index] ?? 'vide',
      entryChildren,
      minfChildren,
      mdiaChildren,
      sampleEntryTypes?.[index],
      hdlrBoxes?.[index],
    ),
  );
  const mvex = fragmented ? box('mvex') : new Uint8Array();
  return box('moov', join(fullBox('mvhd', new Uint8Array(16)), ...tracks, mvex));
}

function trun(count: number, perSampleFields = 0, physicalCount = count): Bytes {
  const fieldFlags = [0x100, 0x200, 0x400, 0x800].slice(0, perSampleFields);
  const flags = fieldFlags.reduce((sum, flag) => sum | flag, 0);
  const fixed = join(view32(count), new Uint8Array(physicalCount * perSampleFields * 4));
  return fullBox('trun', fixed, 0, flags);
}

function fragmented(samples: number[]): Bytes {
  const init = moov([stsz(0)], [1], true);
  const fragments = samples.map((count) =>
    box('moof', box('traf', join(fullBox('tfhd', view32(1)), trun(count)))),
  );
  return join(init, ...fragments);
}

function buffer(bytes: Bytes): ArrayBuffer {
  return bytes.slice().buffer;
}

function makeGuard(overrides: Partial<Mp4ResourceGuardOptions> = {}) {
  return createMp4ResourceGuard(overrides);
}

function inspect(
  bytes: Bytes,
  offset = 0,
  options: { final?: boolean; supplemental?: boolean; canonical?: boolean } = {},
) {
  return makeGuard().inspect(buffer(bytes), offset, options);
}

function locate(bytes: Bytes, fourcc: string): number {
  const needle = new TextEncoder().encode(fourcc);
  for (let offset = 0; offset <= bytes.byteLength - needle.byteLength; offset++) {
    if (needle.every((value, index) => bytes[offset + index] === value)) return offset;
  }
  throw new Error(`Missing ${fourcc} in test box.`);
}

function moovWithExtraTrakBox(extra: Bytes, samples: Bytes = stsz(1)): Bytes {
  const base = track(1, samples);
  return box(
    'moov',
    join(fullBox('mvhd', new Uint8Array(16)), box('trak', join(base.subarray(8), extra))),
  );
}

function esdsDescriptor(tag: number, body: Bytes): Bytes {
  return join(new Uint8Array([tag, body.byteLength]), body);
}

describe('stream-transmux-resource-guard (B89-R2A)', () => {
  it('reserves the conservative unknown-parser base before metadata arrives', () => {
    const guard = makeGuard();
    const expected = Math.ceil(1_885_267.7263535133 * 1.1);
    expect(guard.usage.mode).toBe('unknown');
    expect(guard.usage.estimatedBytes).toBe(expected);
    const result = guard.inspect(buffer(ftyp()), 0);
    expect(result.decision).toBe('append');
    expect(result.usage.estimatedBytes).toBe(
      Math.ceil((1_885_267.7263535133 + 128 + ftyp().byteLength) * 1.1),
    );
  });

  it('counts compatible brands in ftyp instead of treating them as a fixed-size box', () => {
    const brands = box(
      'ftyp',
      join(new TextEncoder().encode('isom'), view32(0), new TextEncoder().encode('isommp42')),
    );
    const result = inspect(brands, 0, { final: true });
    expect(result.decision).toBe('append');
    expect(result.usage.auxiliaryUnits).toBeGreaterThan(1);
    expect(result.usage.metadataBytes).toBe(brands.byteLength);
  });

  it('caps and accounts opaque top-level boxes before passing them to MP4Box', () => {
    const payload = new Uint8Array(8 * 1024 * 1024);
    const input = box('free', payload);
    const result = inspect(input, 0);
    expect(result.decision).toBe('reject');
    expect(result.reason).toBe('resource-limit');
  });

  it('fails closed on an unmodeled top-level box type', () => {
    const result = inspect(box('ssix', join(view32(1), view32(0), view32(1))), 0, { final: true });
    expect(result.decision).toBe('reject');
    expect(result.reason).toBe('unsupported-structure');
  });

  it('accepts unknown non-blacklisted nested leaves within the metadata budget and rejects blacklisted ones', () => {
    const unknown = inspect(moov([join(stsz(1), box('zzzz'))]), 0, { final: true });
    expect(unknown.decision).toBe('append');

    const cslg = inspect(moov([join(stsz(1), fullBox('cslg', new Uint8Array(20)))]), 0, {
      final: true,
    });
    expect(cslg.decision).toBe('append');

    const blacklisted = inspect(moov([join(stsz(1), box('sinf', new Uint8Array(8)))]), 0, {
      final: true,
    });
    expect(blacklisted.decision).toBe('reject');
    expect(blacklisted.reason).toBe('unsupported-structure');
  });

  it('rejects a known parser box in the wrong container context', () => {
    const result = inspect(box('moov', stsz(1)), 0, { final: true });
    expect(result.decision).toBe('reject');
    expect(result.reason).toBe('unsupported-structure');
  });

  it('admits every registered sample-entry parser before materialization', () => {
    const sampleEntries = Object.keys((BoxParser as any).sampleEntry) as string[];
    expect(sampleEntries.length).toBe(54);
    for (const type of sampleEntries) {
      const handler = type === 'mp4a' ? 'soun' : 'vide';
      const result = inspect(
        moov([stsz(1)], undefined, false, [handler], undefined, undefined, undefined, [type]),
        0,
        { final: true },
      );
      expect(result.decision, `type=${type}`).toBe('append');
    }
  });

  it('rejects every registered sample-group dispatch except the measured roll subset', () => {
    const groups = Object.keys((BoxParser as any).sampleGroupEntry) as string[];
    expect(groups.length).toBe(18);
    for (const group of groups) {
      const sgpd = fullBox(
        'sgpd',
        join(new TextEncoder().encode(group), view32(1), new Uint8Array(2)),
      );
      const result = inspect(moov([join(stsz(1), sgpd)]), 0, { final: true });
      if (group === 'roll') {
        expect(result.decision, `group=${group}`).toBe('append');
      } else {
        expect(result.decision, `group=${group}`).toBe('reject');
        expect(result.reason, `group=${group}`).toBe('unsupported-structure');
      }
    }
  });

  it('rejects avc1/mp4a sample entries mapped to the opposite track handler', () => {
    for (const [type, handler] of [
      ['avc1', 'soun'],
      ['mp4a', 'vide'],
    ] as const) {
      const result = inspect(
        moov([stsz(1)], undefined, false, [handler], undefined, undefined, undefined, [type]),
        0,
        { final: true },
      );
      expect(result.decision, `${type} in ${handler}`).toBe('reject');
      expect(result.reason, `${type} in ${handler}`).toBe('unsupported-structure');
    }
  });

  it('accepts generic opaque UUID metadata boxes and rejects blacklisted dynamic-dispatch UUIDs', () => {
    const buildUuid = (parent: string, userType: Bytes) => {
      const value = box('uuid', join(userType, box('free')));
      if (parent === 'top-level') return value;
      if (parent === 'sample-entry') return moov([stsz(1)], undefined, false, undefined, value);
      if (parent === 'moov')
        return box('moov', join(fullBox('mvhd', new Uint8Array(16)), track(1, stsz(1)), value));
      return moov([join(stsz(1), value)]);
    };
    const benignUserType = new Uint8Array(16).fill(0x41);
    for (const parent of ['top-level', 'moov', 'nested', 'sample-entry']) {
      const result = inspect(buildUuid(parent, benignUserType), 0, { final: true });
      expect(result.decision, parent).toBe('append');
    }

    const piffUserType = Uint8Array.from([
      0xd0, 0x8a, 0x4f, 0x18, 0x10, 0xf3, 0x4a, 0x82, 0xb6, 0xc8, 0x32, 0xd8, 0xab, 0xa1, 0x83,
      0xd3,
    ]);
    for (const parent of ['top-level', 'moov', 'nested', 'sample-entry']) {
      const result = inspect(buildUuid(parent, piffUserType), 0, { final: true });
      expect(result.decision, `blacklisted:${parent}`).toBe('reject');
      expect(result.reason, `blacklisted:${parent}`).toBe('unsupported-structure');
    }

    const truncated = inspect(box('uuid', new Uint8Array(8)), 0, { final: true });
    expect(truncated.decision).toBe('reject');
    expect(truncated.reason).toBe('invalid-structure');

    const directMetaAndUuid = join(
      ftyp(),
      box('uuid', join(benignUserType, new Uint8Array(16))),
      box(
        'moov',
        join(
          fullBox('mvhd', new Uint8Array(16)),
          track(1, stsz(5)),
          box('uuid', join(benignUserType, new Uint8Array(16))),
          box(
            'meta',
            join(new Uint8Array(4), box('ilst', box('©nam', box('data', new Uint8Array(8))))),
          ),
          box('udta', box('Xtra', new Uint8Array(16))),
        ),
      ),
    );
    expect(inspect(directMetaAndUuid, 0, { final: true }).decision).toBe('append');
  });

  it('accepts unknown sample-entry leaves and rejects blacklisted containers', () => {
    const leaf = inspect(moov([stsz(1)], undefined, false, undefined, box('zzzz')), 0, {
      final: true,
    });
    expect(leaf.decision).toBe('append');

    const colr = inspect(
      moov([stsz(1)], undefined, false, undefined, box('colr', new Uint8Array(11))),
      0,
      { final: true },
    );
    expect(colr.decision).toBe('append');

    const container = inspect(moov([stsz(1)], undefined, false, undefined, box('moov')), 0, {
      final: true,
    });
    expect(container.decision).toBe('reject');
    expect(container.reason).toBe('unsupported-structure');
  });

  it('admits only a short, valid elng language tag in mdia and budgets its parser allocation', () => {
    const baseline = inspect(moov([stsz(1)]), 0, { final: true });
    const languageTag = fullBox('elng', new TextEncoder().encode('fr-FR'));
    const accepted = inspect(
      moov([stsz(1)], undefined, false, undefined, undefined, undefined, languageTag),
      0,
      { final: true },
    );
    expect(accepted.decision).toBe('append');
    expect(accepted.usage.auxiliaryUnits - baseline.usage.auxiliaryUnits).toBe(8);

    const wrongParent = inspect(
      moov([stsz(1)], undefined, false, undefined, undefined, languageTag),
      0,
      { final: true },
    );
    expect(wrongParent.decision).toBe('reject');
    expect(wrongParent.reason).toBe('unsupported-structure');

    const tooLong = fullBox('elng', new TextEncoder().encode('a'.repeat(64)));
    const oversized = inspect(
      moov([stsz(1)], undefined, false, undefined, undefined, undefined, tooLong),
      0,
      { final: true },
    );
    expect(oversized.decision).toBe('reject');
    expect(oversized.reason).toBe('unsupported-structure');
  });

  it('rejects an expanding registered child inside dref rather than trusting its entry count alone', () => {
    const nestedExpansion = box('subs', join(view32(1), view32(1), new Uint8Array(2)));
    const dref = fullBox('dref', join(view32(1), nestedExpansion));
    const result = inspect(
      moov([stsz(1)], undefined, false, undefined, new Uint8Array(), box('dinf', dref)),
      0,
      { final: true },
    );
    expect(result.decision).toBe('reject');
    expect(result.reason).toBe('unsupported-structure');
  });

  it('rejects non-self-contained and multiple data references', () => {
    const externalUrl = fullBox('url ', new TextEncoder().encode('https://invalid.example/'), 0, 0);
    const externalDinf = box('dinf', fullBox('dref', join(view32(1), externalUrl)));
    const external = inspect(
      moov([stsz(1)], undefined, false, undefined, new Uint8Array(), externalDinf),
      0,
      { final: true },
    );
    expect(external.decision).toBe('reject');
    expect(external.reason).toBe('unsupported-structure');

    const url = fullBox('url ', new Uint8Array(), 0, 1);
    const duplicateDinf = box('dinf', fullBox('dref', join(view32(2), url, url)));
    const duplicated = inspect(
      moov([stsz(1)], undefined, false, undefined, new Uint8Array(), duplicateDinf),
      0,
      { final: true },
    );
    expect(duplicated.decision).toBe('reject');
    expect(duplicated.reason).toBe('resource-limit');
  });

  it('accepts only the exact self-contained dref grammar under minf/dinf', () => {
    const url = (flags = 1, version = 0, payload = new Uint8Array()) =>
      fullBox('url ', payload, version, flags);
    const dref = (count: number, ...entries: Bytes[]) =>
      fullBox('dref', join(view32(count), ...entries));
    const withinDinf = (value: Bytes) =>
      moov([stsz(1)], undefined, false, undefined, undefined, box('dinf', value));
    const valid = inspect(withinDinf(dref(1, url())), 0, { final: true });
    expect(valid.decision).toBe('append');

    const urn = box('urn ', new TextEncoder().encode('name'));
    const cases: Array<{ label: string; bytes: Bytes }> = [
      { label: 'zero count', bytes: withinDinf(dref(0)) },
      { label: 'count two', bytes: withinDinf(dref(2, url(), url())) },
      { label: 'one count with two entries', bytes: withinDinf(dref(1, url(), url())) },
      { label: 'count mismatch', bytes: withinDinf(dref(2, url())) },
      { label: 'urn entry', bytes: withinDinf(dref(1, urn)) },
      {
        label: 'external URL flags',
        bytes: withinDinf(dref(1, url(0, 0, new TextEncoder().encode('external')))),
      },
      { label: 'URL version one', bytes: withinDinf(dref(1, url(1, 1))) },
      { label: 'trailing dref bytes', bytes: withinDinf(dref(1, url(), new Uint8Array([1]))) },
      {
        label: 'dref outside dinf',
        bytes: moov([stsz(1)], undefined, false, undefined, undefined, dref(1, url())),
      },
      {
        label: 'dinf outside minf',
        bytes: moov(
          [stsz(1)],
          undefined,
          false,
          undefined,
          undefined,
          undefined,
          box('dinf', dref(1, url())),
        ),
      },
      { label: 'unknown entry', bytes: withinDinf(dref(1, box('zzzz'))) },
    ];
    for (const item of cases) {
      const result = inspect(item.bytes, 0, { final: true });
      expect(result.decision, item.label).toBe('reject');
    }
  });

  it('accepts benign opaque top-level atoms and rejects blacklisted types across header forms', () => {
    const benign = box('zzzz');
    const benignZero = benign.slice();
    new DataView(benignZero.buffer).setUint32(0, 0);
    expect(inspect(benign, 0, { final: true }).decision).toBe('append');
    expect(inspect(benignZero, 0, { final: true }).decision).toBe('append');

    const blacklisted = box('ssix', join(view32(1), view32(0), view32(1)));
    const sizeZero = blacklisted.slice();
    new DataView(sizeZero.buffer).setUint32(0, 0);
    const extended = new Uint8Array(20);
    const extendedView = new DataView(extended.buffer);
    extendedView.setUint32(0, 1);
    extended.set(new TextEncoder().encode('ssix'), 4);
    extendedView.setBigUint64(8, 20n);
    for (const [label, bytes] of [
      ['ordinary', blacklisted],
      ['size-zero', sizeZero],
      ['largesize', extended],
    ] as const) {
      const result = inspect(bytes, 0, { final: true });
      expect(result.decision, label).toBe('reject');
      expect(result.reason, label).toBe('unsupported-structure');
    }
  });

  it('caps compatible brands before MP4Box materializes the brand list', () => {
    const compatibleBrands = new Uint8Array(65 * 4);
    const input = box('ftyp', join(new TextEncoder().encode('isom'), view32(0), compatibleBrands));
    const result = inspect(input, 0, { final: true });
    expect(result.decision).toBe('reject');
    expect(result.reason).toBe('resource-limit');
  });

  it('reads the real sidx reference_count field for both supported versions', () => {
    const version0 = fullBox(
      'sidx',
      join(
        view32(1),
        view32(1),
        view32(0),
        view32(0),
        new Uint8Array(2),
        new Uint8Array([0, 1]),
        new Uint8Array(12),
      ),
    );
    const acceptedV0 = inspect(version0, 0, { final: true });
    expect(acceptedV0.decision).toBe('append');
    expect(acceptedV0.usage.auxiliaryUnits).toBe(4);

    const version1 = fullBox(
      'sidx',
      join(
        view32(1),
        view32(1),
        new Uint8Array(8),
        new Uint8Array(8),
        new Uint8Array(2),
        new Uint8Array([0, 1]),
        new Uint8Array(12),
      ),
      1,
    );
    expect(inspect(version1, 0, { final: true }).decision).toBe('append');
    const truncated = inspect(
      fullBox(
        'sidx',
        join(view32(1), view32(1), view32(0), view32(0), new Uint8Array(2), new Uint8Array([0, 1])),
      ),
      0,
      { final: true },
    );
    expect(truncated.decision).toBe('reject');
    expect(truncated.reason).toBe('invalid-structure');
  });

  it('applies probe-derived extra auxiliary units to materialized parser entries and trun arrays', () => {
    const baseline = inspect(moov([stsz(1)]), 0, { final: true });
    const sbgp = fullBox(
      'sbgp',
      join(new TextEncoder().encode('roll'), view32(1), view32(1), view32(1)),
    );
    const measuredSbgp = inspect(moov([join(stsz(1), sbgp)]), 0, { final: true });
    expect(measuredSbgp.usage.auxiliaryUnits - baseline.usage.auxiliaryUnits).toBe(9);

    const avcConfiguration = (parameterSets: Bytes) => box('avcC', parameterSets);
    const avcPrefix = new Uint8Array([1, 66, 0, 30, 0xff]);
    const noParameterSets = avcConfiguration(join(avcPrefix, new Uint8Array([0, 0])));
    const oneSps = avcConfiguration(join(avcPrefix, new Uint8Array([1, 0, 1, 0x67, 0])));
    const avcBaseline = inspect(moov([stsz(1)], undefined, false, undefined, noParameterSets), 0, {
      final: true,
    });
    const avcMeasured = inspect(moov([stsz(1)], undefined, false, undefined, oneSps), 0, {
      final: true,
    });
    expect(avcMeasured.usage.auxiliaryUnits - avcBaseline.usage.auxiliaryUnits).toBe(6);

    const fragmentedInit = moov([stsz(0)], [1], true);
    const fragment = (fieldCount: number) =>
      box('moof', box('traf', join(fullBox('tfhd', view32(1)), trun(1, fieldCount))));
    const noOptionalFields = inspect(join(fragmentedInit, fragment(0)), 0, { final: true });
    const oneOptionalField = inspect(join(fragmentedInit, fragment(1)), 0, { final: true });
    expect(oneOptionalField.usage.auxiliaryUnits - noOptionalFields.usage.auxiliaryUnits).toBe(3);
  });

  it('applies the calibrated co64 per-entry charge', () => {
    const table = (count: number) =>
      fullBox('co64', join(view32(count), new Uint8Array(count * 8)));
    const empty = inspect(moov([join(stsz(1), table(0))]), 0, { final: true });
    const oneEntry = inspect(moov([join(stsz(1), table(1))]), 0, { final: true });
    expect(empty.decision).toBe('append');
    expect(oneEntry.decision).toBe('append');
    expect(oneEntry.usage.auxiliaryUnits - empty.usage.auxiliaryUnits).toBe(7);
  });

  it('rejects unknown sample-group parsers even when a fixed entry width is declared', () => {
    const sgpd = fullBox(
      'sgpd',
      join(new TextEncoder().encode('rash'), view32(4), view32(1), view32(0)),
      1,
    );
    const result = inspect(moov([join(stsz(1), sgpd)]), 0, { final: true });
    expect(result.decision).toBe('reject');
    expect(result.reason).toBe('unsupported-structure');
  });

  it('weights MP4Box 2.4.1 sample-group entries above the generic auxiliary charge', () => {
    const baseline = inspect(moov([stsz(1)]), 0, { final: true });
    const count = 3;
    const entries = new Uint8Array(count * 2);
    const sgpd = fullBox('sgpd', join(new TextEncoder().encode('roll'), view32(count), entries));
    const measured = inspect(moov([join(stsz(1), sgpd)]), 0, { final: true });
    expect(measured.decision).toBe('append');
    expect(measured.usage.auxiliaryUnits - baseline.usage.auxiliaryUnits).toBe(count * 11 + 2);
  });

  it('rejects sgpd version 2 because MP4Box 2.4.1 does not materialize its entries correctly', () => {
    const sgpd = fullBox(
      'sgpd',
      join(
        new TextEncoder().encode('roll'),
        view32(2),
        view32(0),
        view32(1),
        view32(2),
        new Uint8Array(2),
      ),
      2,
    );
    const result = inspect(moov([join(stsz(1), sgpd)]), 0, { final: true });
    expect(result.decision).toBe('reject');
    expect(result.reason).toBe('unsupported-structure');
  });

  it('weights sample-description objects and each visited MP4Box box in the pre-parser estimate', () => {
    const result = inspect(join(ftyp(), moov([stsz(1)])), 0, { final: true });
    expect(result.decision).toBe('append');
    expect(result.usage.auxiliaryUnits).toBe(18 + 2 * result.usage.visitedBoxes);
  });

  it('R2A-001 rejects a uniform-size stsz count before parser expansion', () => {
    const result = makeGuard({ perParserBudgetBytes: 2_000_000 }).inspect(
      buffer(moov([stsz(10_000_000)])),
      0,
      { final: true },
    );
    expect(result.decision).toBe('reject');
    expect(result.reason).toBe('resource-limit');
  });

  it('R2A-002 rejects variable-size stsz with missing entries', () => {
    const result = inspect(moov([stsz(2, 0, 4)]), 0, { final: true });
    expect(result.decision).toBe('reject');
    expect(result.reason).toBe('invalid-structure');
  });

  it('R2A-003 accounts the installed MP4Box stz2 expanding parser', () => {
    const result = makeGuard({ perParserBudgetBytes: 2_000_000 }).inspect(
      buffer(moov([stz2(10_000_000)])),
      0,
      { final: true },
    );
    expect(result.decision).toBe('reject');
    expect(result.reason).toBe('resource-limit');
  });

  it('R2A-004 rejects an abusive trun sample_count', () => {
    const result = makeGuard({ perParserBudgetBytes: 2_000_000 }).inspect(
      buffer(fragmented([10_000_000])),
      0,
      { final: true },
    );
    expect(result.decision).toBe('reject');
    expect(result.reason).toBe('resource-limit');
  });

  it('R2A-005 rejects trun fields whose physical length disagrees with flags', () => {
    const result = inspect(
      join(
        moov([stsz(0)], [1], true),
        box('moof', box('traf', join(fullBox('tfhd', view32(1)), trun(2, 2, 1)))),
      ),
      0,
      { final: true },
    );
    expect(result.decision).toBe('reject');
    expect(result.reason).toBe('invalid-structure');
  });

  it('R2A-006 accumulates multiple trun sample counts across fragments', () => {
    const result = makeGuard({ perParserBudgetBytes: 4_500_000 }).inspect(
      buffer(fragmented([10_000, 10_000])),
      0,
      { final: true },
    );
    expect(result.decision).toBe('reject');
    expect(result.usage.declaredSamples).toBeGreaterThan(10_000);
  });

  it('R2A-007 combines sample counts from multiple tracks', () => {
    const result = makeGuard({ perParserBudgetBytes: 5_000_000 }).inspect(
      buffer(moov([stsz(10_000), stsz(10_000)])),
      0,
      { final: true },
    );
    expect(result.decision).toBe('reject');
    expect(result.usage.declaredSamples).toBe(20_000);
  });

  it('R2A-008 carries a split ordinary box header across chunks', () => {
    const source = box('ftyp', new Uint8Array(8));
    const guard = makeGuard();
    expect(guard.inspect(buffer(source.subarray(0, 3)), 0).decision).toBe('append');
    expect(guard.inspect(buffer(source.subarray(3)), 3, { final: true }).decision).toBe('append');
  });

  it('R2A-009 handles a split largesize header without confusing incompleteness with corruption', () => {
    const bytes = new Uint8Array(16);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 1);
    bytes.set(new TextEncoder().encode('free'), 4);
    view.setBigUint64(8, 16n);
    const guard = makeGuard();
    expect(guard.inspect(buffer(bytes.subarray(0, 11)), 0).decision).toBe('append');
    expect(guard.inspect(buffer(bytes.subarray(11)), 11, { final: true }).decision).toBe('append');
  });

  it('R2A-010 handles a split FullBox prefix', () => {
    const bytes = moov([stsz(1)]);
    const split = 8 + 8 + 4 + 8 + 2;
    const guard = makeGuard();
    expect(guard.inspect(buffer(bytes.subarray(0, split)), 0).decision).toBe('append');
    expect(guard.inspect(buffer(bytes.subarray(split)), split, { final: true }).decision).toBe(
      'append',
    );
    expect(guard.usage.declaredSamples).toBe(1);
  });

  it('R2A-011 handles stsz sample_count split across chunks', () => {
    const bytes = moov([stsz(4)]);
    const split = 8 + 8 + 4 + 2;
    const guard = makeGuard();
    expect(guard.inspect(buffer(bytes.subarray(0, split)), 0).decision).toBe('append');
    expect(guard.inspect(buffer(bytes.subarray(split)), split, { final: true }).decision).toBe(
      'append',
    );
    expect(guard.usage.declaredSamples).toBe(4);
  });

  it('R2A-012 handles trun sample_count split across chunks', () => {
    const bytes = fragmented([3]);
    const split = bytes.byteLength - 6;
    const guard = makeGuard();
    expect(guard.inspect(buffer(bytes.subarray(0, split)), 0).decision).toBe('append');
    expect(guard.inspect(buffer(bytes.subarray(split)), split, { final: true }).decision).toBe(
      'append',
    );
    expect(guard.usage.declaredSamples).toBe(3);
  });

  it('R2A-013 accepts a complete initial moov', () => {
    const result = inspect(moov([stsz(100)]), 0, { final: true, canonical: true });
    expect(result.decision).toBe('append');
    expect(result.usage.mode).toBe('classic');
  });

  it('R2A-014 accepts moov bytes split across contiguous chunks with bounded retention', () => {
    const bytes = moov([stsz(100)]);
    const split = Math.floor(bytes.byteLength / 2);
    const guard = makeGuard();
    const partial = guard.inspect(buffer(bytes.subarray(0, split)), 0, { canonical: true });
    expect(partial.decision).toBe('append');
    expect(partial.retainedBytes).toBe(split);
    const completed = guard.inspect(buffer(bytes.subarray(split)), split, {
      final: true,
      canonical: true,
    });
    expect(completed.decision).toBe('append');
    expect(completed.pendingBytes).toBe(0);
    expect(completed.retainedBytes).toBe(bytes.byteLength);
    expect(completed.usage.declaredSamples).toBe(100);
  });

  it('R2A-015 accepts a separately supplied complete moov at its absolute offset', () => {
    const result = inspect(moov([stsz(100)]), 8_000_000, { supplemental: true, canonical: true });
    expect(result.decision).toBe('append');
    expect(result.usage.metadataBytes).toBeGreaterThan(0);
  });

  it('R2A-016 cumulatively accounts sequential moof boxes', () => {
    const result = inspect(fragmented([20, 30]), 0, { final: true });
    expect(result.decision).toBe('append');
    expect(result.usage.mode).toBe('fragmented');
    expect(result.usage.declaredSamples).toBe(50);
  });

  it('R2A-017 skips mdat payload signatures without scanning them as boxes', () => {
    const payload = join(new TextEncoder().encode('moovmooftrun'), new Uint8Array(64));
    const result = inspect(join(box('mdat', payload), moov([stsz(1)])), 0, { final: true });
    expect(result.decision).toBe('append');
    expect(result.usage.declaredSamples).toBe(1);
  });

  it('R2A-018 rejects a box size smaller than its header', () => {
    const bytes = join(view32(4), new TextEncoder().encode('free'));
    expect(inspect(bytes, 0, { final: true }).reason).toBe('invalid-structure');
  });

  it('R2A-019 rejects an invalid largesize', () => {
    const bytes = new Uint8Array(16);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 1);
    bytes.set(new TextEncoder().encode('moov'), 4);
    view.setBigUint64(8, 0xffff_ffff_ffff_ffffn);
    expect(inspect(bytes, 0, { final: true }).reason).toBe('invalid-structure');
  });

  it('R2A-020 rejects absolute-offset overflow', () => {
    expect(inspect(box('free'), Number.MAX_SAFE_INTEGER - 3).reason).toBe('invalid-structure');
  });

  it('R2A-021 rejects partial metadata at EOF before flush', () => {
    const bytes = moov([stsz(100)]);
    const guard = makeGuard();
    const result = guard.inspect(buffer(bytes.subarray(0, bytes.byteLength - 1)), 0, {
      final: true,
    });
    expect(result.decision).toBe('reject');
    expect(result.reason).toBe('invalid-structure');
  });

  it('R2A-022 fails closed on an installed expanding structure not modeled by the estimator', () => {
    const result = inspect(
      moov([join(stsz(1), fullBox('subs', join(view32(1), view32(1), new Uint8Array(2))))]),
      0,
      { final: true },
    );
    expect(result.decision).toBe('reject');
    expect(result.reason).toBe('unsupported-structure');
  });

  it('R2A-023 fails closed for a track handler outside the characterized media set', () => {
    const result = inspect(moov([stsz(1)], [1], false, ['meta']), 0, { final: true });
    expect(result.reason).toBe('unsupported-structure');
  });

  it('R2A-024 rejects duplicate track IDs', () => {
    const result = inspect(moov([stsz(1), stsz(1)], [1, 1]), 0, { final: true });
    expect(result.reason).toBe('invalid-structure');
  });

  it('R2A-025 deduplicates an identical moov range within one parser', () => {
    const bytes = moov([stsz(10)]);
    const guard = makeGuard();
    const first = guard.inspect(buffer(bytes), 0, { final: true, canonical: true });
    const second = guard.inspect(buffer(bytes), 0, { final: true });
    expect(first.decision).toBe('append');
    expect(second.decision).toBe('append');
    expect(second.usage.estimatedBytes).toBe(first.usage.estimatedBytes);
  });

  it('R2A-026 accounts the same moov independently in a new parser', () => {
    const bytes = moov([stsz(10)]);
    const first = makeGuard().inspect(buffer(bytes), 0, { final: true, canonical: true });
    const second = makeGuard().inspect(buffer(bytes), 0, { final: true, canonical: true });
    expect(second.usage.estimatedBytes).toBe(first.usage.estimatedBytes);
  });

  it('R2A-027 permits a cost exactly at the configured budget', () => {
    const bytes = moov([stsz(10)]);
    const estimate = makeGuard().inspect(buffer(bytes), 0, { final: true }).usage.estimatedBytes;
    const result = makeGuard({ perParserBudgetBytes: estimate }).inspect(buffer(bytes), 0, {
      final: true,
    });
    expect(result.decision).toBe('append');
  });

  it('R2A-028 rejects a cost one byte above the configured budget', () => {
    const bytes = moov([stsz(10)]);
    const estimate = makeGuard().inspect(buffer(bytes), 0, { final: true }).usage.estimatedBytes;
    const result = makeGuard({ perParserBudgetBytes: estimate - 1 }).inspect(buffer(bytes), 0, {
      final: true,
    });
    expect(result.reason).toBe('resource-limit');
  });

  it('R2A-029 rejects huge sample declarations using constant-size metadata', () => {
    const bytes = moov([stsz(0xffff_ffff)]);
    const started = performance.now();
    const result = makeGuard({ perParserBudgetBytes: 2_000_000 }).inspect(buffer(bytes), 0, {
      final: true,
    });
    expect(result.reason).toBe('resource-limit');
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('R2A-030 enforces the visited-box limit', () => {
    const result = makeGuard({ maxVisitedBoxes: 2 }).inspect(buffer(moov([stsz(1)])), 0, {
      final: true,
    });
    expect(result.reason).toBe('resource-limit');
  });

  it('enforces the visited-box limit cumulatively across separate fragments', () => {
    const init = moov([stsz(0)], [1], true);
    const baseline = inspect(init, 0, { final: true }).usage.visitedBoxes;
    const guard = makeGuard({ maxVisitedBoxes: baseline + 3 });
    expect(guard.inspect(buffer(init), 0).decision).toBe('append');
    const fragment = box('moof', box('traf', join(fullBox('tfhd', view32(1)), trun(0))));
    expect(guard.inspect(buffer(fragment), init.byteLength).reason).toBe('resource-limit');
  });

  it('R2A-031 enforces the metadata nesting limit', () => {
    const result = makeGuard({ maxDepth: 3 }).inspect(buffer(moov([stsz(1)])), 0, { final: true });
    expect(result.reason).toBe('resource-limit');
  });

  it('R2A-032 enforces bounded incomplete metadata retention', () => {
    const data = new Uint8Array(128);
    new DataView(data.buffer).setUint32(0, 1024);
    data.set(new TextEncoder().encode('moov'), 4);
    const result = makeGuard({ maxMetadataBoxBytes: 64 }).inspect(buffer(data), 0);
    expect(result.reason).toBe('resource-limit');
  });

  it('R2A-033 supports an out-of-order supplemental moov without joining file ranges', () => {
    const guard = makeGuard();
    expect(guard.inspect(buffer(ftyp()), 0).decision).toBe('append');
    const result = guard.inspect(buffer(moov([stsz(1)])), 9_000_000, {
      supplemental: true,
      canonical: true,
    });
    expect(result.decision).toBe('append');
  });

  it('R2A-034 rejects overlapping non-identical structural ranges', () => {
    const guard = makeGuard();
    guard.inspect(buffer(moov([stsz(1)])), 0, { final: true, canonical: true });
    const result = guard.inspect(buffer(moov([stsz(2)])), 0, { final: true });
    expect(result.reason).toBe('invalid-structure');
  });

  it('rejects an out-of-order input that overlaps a known range and extends beyond it', () => {
    const guard = makeGuard();
    const mdat = box('mdat', new Uint8Array(16));
    expect(guard.inspect(buffer(mdat), 0).decision).toBe('append');
    const partialOverlap = new Uint8Array(20).buffer;
    expect(guard.inspect(partialOverlap, 8).reason).toBe('invalid-structure');
  });

  it('R2A-035 accepts characterized video and audio tracks', () => {
    const result = inspect(moov([stsz(100), stsz(200)], [1, 2], false, ['vide', 'soun']), 0, {
      final: true,
    });
    expect(result.decision).toBe('append');
    expect(result.usage.declaredSamples).toBe(300);
  });

  it('counts bounded QuickTime ilst entries instead of rejecting valid track metadata', () => {
    const item = box(
      '©too',
      box('data', join(view32(1), view32(0), new TextEncoder().encode('Lavf'))),
    );
    const metadata = box('udta', box('meta', join(new Uint8Array(4), box('ilst', item))));
    const bytes = box(
      'moov',
      join(fullBox('mvhd', new Uint8Array(16)), track(1, stsz(1)), metadata),
    );
    const result = inspect(bytes, 0, { final: true });
    expect(result.decision).toBe('append');
    expect(result.reason).toBeUndefined();
    expect(result.usage.visitedBoxes).toBeGreaterThan(10);
  });

  it('accepts multiple iTunes tags in a fast-start chunk with ftyp, moov and mdat', () => {
    const data = (value: string) =>
      box('data', join(view32(1), view32(0), new TextEncoder().encode(value)));
    const items = ['©nam', '©ART', '©wrt', '©cmt', '©gen', '©too'].map((type) =>
      box(type, data(type)),
    );
    const custom = box(
      '----',
      join(
        fullBox('mean', new TextEncoder().encode('com.apple.iTunes')),
        fullBox('name', new TextEncoder().encode('iTunNORM')),
        data('00000000'),
      ),
    );
    const metadata = box(
      'udta',
      box('meta', join(new Uint8Array(4), box('ilst', join(...items, custom)))),
    );
    const bytes = join(
      ftyp(),
      box('moov', join(fullBox('mvhd', new Uint8Array(16)), track(1, stsz(300)), metadata)),
      box('free'),
      box('mdat', new Uint8Array(64)),
    );
    const result = inspect(bytes, 0, { final: true });
    expect(result.decision).toBe('append');
    expect(result.reason).toBeUndefined();
    expect(result.complete).toBe(true);
  });

  it('rejects non-metadata children nested inside an ilst item', () => {
    const item = box('©nam', box('trak', new Uint8Array(8)));
    const metadata = box('udta', box('meta', join(new Uint8Array(4), box('ilst', item))));
    const bytes = box(
      'moov',
      join(fullBox('mvhd', new Uint8Array(16)), track(1, stsz(1)), metadata),
    );
    expect(inspect(bytes, 0, { final: true }).reason).toBe('unsupported-structure');
  });

  it('accepts track-level udta name atoms written by DVR encoders', () => {
    const baseTrack = track(1, stsz(30));
    const withUdta = box(
      'trak',
      join(
        baseTrack.subarray(8),
        box('udta', box('name', new TextEncoder().encode('Video Track'))),
      ),
    );
    const bytes = box('moov', join(fullBox('mvhd', new Uint8Array(16)), withUdta));
    const result = inspect(bytes, 100_000, { supplemental: true, canonical: true, final: true });
    expect(result.decision).toBe('append');
    expect(result.reason).toBeUndefined();
  });

  it('rejects container atoms hidden under track-level udta', () => {
    const baseTrack = track(1, stsz(1));
    const withUdta = box(
      'trak',
      join(baseTrack.subarray(8), box('udta', box('sinf', new Uint8Array(8)))),
    );
    const bytes = box('moov', join(fullBox('mvhd', new Uint8Array(16)), withUdta));
    expect(inspect(bytes, 0, { final: true }).reason).toBe('unsupported-structure');
  });

  it('R2A-036 accepts characterized multitrack input without an arbitrary track cap', () => {
    const result = inspect(moov([stsz(10), stsz(20), stsz(30)], [1, 2, 3]), 0, { final: true });
    expect(result.decision).toBe('append');
    expect(result.usage.declaredSamples).toBe(60);
  });

  it('R2A-037 accepts a valid fragmented initialization and cumulative trun data', () => {
    const result = inspect(fragmented([10, 20]), 0, { final: true });
    expect(result.decision).toBe('append');
    expect(result.usage.mode).toBe('fragmented');
    expect(result.usage.declaredSamples).toBe(30);
  });

  it('R2A-038 accepts a complete moov supplied at a nonzero EOF offset', () => {
    const result = inspect(moov([stsz(50)]), 100_000, {
      supplemental: true,
      canonical: true,
      final: true,
    });
    expect(result.decision).toBe('append');
    expect(result.usage.declaredSamples).toBe(50);
  });

  it('R2A-039 rejects chunked size-zero boxes but accepts an explicitly final size-zero moov', () => {
    const bytes = moov([stsz(1)]);
    new DataView(bytes.buffer).setUint32(0, 0);
    expect(makeGuard().inspect(buffer(bytes), 0).reason).toBe('unsupported-structure');
    const finalResult = makeGuard().inspect(buffer(bytes), 0, { final: true, canonical: true });
    expect(finalResult.decision).toBe('append');
  });

  it('R2A-040 represents valid partial metadata as appendable incompleteness', () => {
    const bytes = moov([stsz(1)]);
    const result = makeGuard().inspect(buffer(bytes.subarray(0, 12)), 0);
    expect(result.decision).toBe('append');
    expect(result.complete).toBe(false);
    expect(result.pendingBytes).toBe(12);
  });

  it('preserves the preflight budget monotonically as fragment boxes arrive', () => {
    const init = moov([stsz(0)], [1], true);
    const fragment1 = box('moof', box('traf', join(fullBox('tfhd', view32(1)), trun(10))));
    const fragment2 = box('moof', box('traf', join(fullBox('tfhd', view32(1)), trun(10))));
    const guard = makeGuard();
    const first = guard.inspect(buffer(init), 0).usage.estimatedBytes;
    const second = guard.inspect(buffer(fragment1), init.byteLength).usage.estimatedBytes;
    const third = guard.inspect(buffer(fragment2), init.byteLength + fragment1.byteLength, {
      final: true,
    }).usage.estimatedBytes;
    expect(second).toBeGreaterThanOrEqual(first);
    expect(third).toBeGreaterThanOrEqual(second);
  });

  it('HDLR-001/002/003/010/011 accepts bounded video/audio names, empty names, and NUL at child end', () => {
    const name = (value: string) => new TextEncoder().encode(value);
    const baseline = inspect(moov([stsz(1)]), 0, { final: true }).usage;
    const validNames = [
      new Uint8Array(),
      name('VideoHandler\0'),
      new Uint8Array([0]),
      name('V\0'),
      name('VideoHandler\0nonzero trailing bytes'),
      ...[16, 64, 256, 1024, 4096, 16384, 65536].map((length) => {
        const value = new Uint8Array(length).fill(0x41);
        value[length - 1] = 0;
        return value;
      }),
    ];
    for (const boundedName of validNames) {
      const bytes = moov(
        [stsz(1)],
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        [box('hdlr', handlerPayload('vide', boundedName))],
      );
      const result = inspect(bytes, 0, { final: true });
      expect(result.decision).toBe('append');
      expect(result.usage.metadataBytes - baseline.metadataBytes).toBe(boundedName.byteLength);
      const nameBytes = boundedName.byteLength === 0 ? 0 : boundedName.indexOf(0) + 1;
      expect(result.usage.auxiliaryUnits - baseline.auxiliaryUnits).toBe(Math.ceil(nameBytes / 64));
    }

    for (const handler of ['vide', 'soun'] as const) {
      const bytes = moov(
        [stsz(1)],
        undefined,
        false,
        [handler],
        undefined,
        undefined,
        undefined,
        undefined,
        [box('hdlr', handlerPayload(handler, name('Handler\0')))],
      );
      expect(inspect(bytes, 0, { final: true }).decision).toBe('append');
    }
  });

  it('HDLR-004/005/006/014 rejects unterminated names even when sibling bytes contain NUL', () => {
    const unterminatedHdlr = box(
      'hdlr',
      handlerPayload('vide', new TextEncoder().encode('missing-nul')),
    );
    const siblingNul = box('free', new Uint8Array([0]));
    const longSiblingNul = box('free', join(new Uint8Array(256).fill(0x53), new Uint8Array([0])));
    const malformed = [
      moov([stsz(1)], undefined, false, undefined, undefined, undefined, siblingNul, undefined, [
        unterminatedHdlr,
      ]),
      moov(
        [stsz(1)],
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        join(siblingNul, longSiblingNul),
        undefined,
        [unterminatedHdlr],
      ),
    ];
    for (const bytes of malformed) {
      const result = inspect(bytes, 0, { final: true });
      expect(result.decision).toBe('reject');
      expect(result.reason).toBe('unsupported-structure');
    }
  });

  it('HDLR-007/008/009 rejects malformed fixed fields, nonzero version, and meta flags', () => {
    const malformedFixed = moov(
      [stsz(1)],
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [box('hdlr', new Uint8Array(23))],
    );
    expect(inspect(malformedFixed, 0, { final: true }).reason).toBe('invalid-structure');

    const wrongVersion = moov(
      [stsz(1)],
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [box('hdlr', handlerPayload('vide', new Uint8Array([0]), 1))],
    );
    expect(inspect(wrongVersion, 0, { final: true }).reason).toBe('unsupported-structure');

    const metaHdlr = box(
      'udta',
      fullBox('meta', box('hdlr', handlerPayload('mdir', new Uint8Array([0]), 0, 1))),
    );
    const metaMoov = box(
      'moov',
      join(fullBox('mvhd', new Uint8Array(16)), track(1, stsz(1)), metaHdlr),
    );
    expect(inspect(metaMoov, 0, { final: true }).reason).toBe('unsupported-structure');
  });

  it('HDLR-012/015 keeps unsupported handlers rejected and applies the same rule to largesize boxes', () => {
    const unsupported = moov(
      [stsz(1)],
      undefined,
      false,
      ['meta'],
      undefined,
      undefined,
      undefined,
      undefined,
      [box('hdlr', handlerPayload('meta', new TextEncoder().encode('MetaHandler\0')))],
    );
    expect(inspect(unsupported, 0, { final: true }).reason).toBe('unsupported-structure');

    const boundedLarge = moov(
      [stsz(1)],
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [
        largeSizeBox(
          box('hdlr', handlerPayload('vide', new TextEncoder().encode('VideoHandler\0'))),
        ),
      ],
    );
    expect(inspect(boundedLarge, 0, { final: true }).decision).toBe('append');

    const unterminatedLarge = moov(
      [stsz(1)],
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [largeSizeBox(box('hdlr', handlerPayload('vide', new TextEncoder().encode('x'))))],
    );
    expect(inspect(unterminatedLarge, 0, { final: true }).reason).toBe('unsupported-structure');
  });

  it('HDLR-013/014 retains partial names until complete and then enforces an in-box terminator', () => {
    const valid = moov(
      [stsz(1)],
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [box('hdlr', handlerPayload('vide', new TextEncoder().encode('VideoHandler\0')))],
    );
    const name = new TextEncoder().encode('VideoHandler\0');
    let nameOffset = -1;
    for (let offset = 0; offset <= valid.byteLength - name.byteLength; offset++) {
      if (name.every((value, index) => valid[offset + index] === value)) {
        nameOffset = offset;
        break;
      }
    }
    expect(nameOffset).toBeGreaterThan(0);
    for (const split of [
      nameOffset - 1,
      nameOffset,
      nameOffset + 5,
      nameOffset + name.byteLength - 1,
    ]) {
      const guard = makeGuard();
      const prefix = valid.subarray(0, split);
      const partial = guard.inspect(buffer(prefix), 0);
      expect(partial.decision).toBe('append');
      expect(partial.complete).toBe(false);
      const tail = valid.subarray(split);
      const complete = guard.inspect(buffer(tail), split, { final: true });
      expect(complete.decision).toBe('append');
      expect(complete.complete).toBe(true);
    }

    const malformed = moov(
      [stsz(1)],
      undefined,
      false,
      undefined,
      undefined,
      box('free', new Uint8Array([0])),
      undefined,
      undefined,
      [box('hdlr', handlerPayload('vide', new TextEncoder().encode('missing-nul')))],
    );
    const guard = makeGuard();
    const childEnd = malformed.byteLength - box('free', new Uint8Array([0])).byteLength;
    const first = guard.inspect(buffer(malformed.subarray(0, childEnd)), 0);
    expect(first.decision).toBe('append');
    expect(first.complete).toBe(false);
    const final = guard.inspect(buffer(malformed.subarray(childEnd)), childEnd, { final: true });
    expect(final.decision).toBe('reject');
    expect(final.reason).toBe('unsupported-structure');
  });
});

describe('stream-transmux-resource-guard lifecycle and malformed metadata', () => {
  it('rejects invalid guard limits', () => {
    for (const options of [
      { perParserBudgetBytes: 0 },
      { maxVisitedBoxes: -1 },
      { maxDepth: 1.5 },
      { maxTracks: 0 },
      { maxSampleDescriptions: Number.NaN },
    ]) {
      expect(() => makeGuard(options as any)).toThrow(TypeError);
    }
  });

  it('rejects invalid inspect input and keeps its first failure sticky', () => {
    const guard = makeGuard();
    const empty = guard.inspect(new Uint8Array(0).buffer, 0);
    expect(empty.decision).toBe('reject');
    expect(empty.reason).toBe('invalid-structure');
    expect(guard.inspect(new ArrayBuffer(1), -1).reason).toBe('invalid-structure');
    expect(guard.inspect({} as any, 0).reason).toBe('invalid-structure');
    expect(guard.inspect(buffer(ftyp()), 0).decision).toBe('reject');
    expect(guard.usage.estimatedBytes).toBeGreaterThan(0);
  });

  it('rejects finish while metadata is retained across chunks', () => {
    const bytes = moov([stsz(1)]);
    const guard = makeGuard();
    const partial = guard.inspect(buffer(bytes.subarray(0, 12)), 0);
    expect(partial.decision).toBe('append');
    expect(partial.pendingBytes).toBe(12);

    const finished = guard.finish();
    expect(finished.decision).toBe('reject');
    expect(finished.reason).toBe('invalid-structure');
    expect(finished.pendingBytes).toBe(12);
    expect(makeGuard().finish().decision).toBe('append');
  });

  it('completes a moov that arrives in three chunks', () => {
    const bytes = moov([stsz(10)]);
    const firstEnd = Math.floor(bytes.byteLength / 3);
    const secondEnd = Math.floor((bytes.byteLength * 2) / 3);
    const guard = makeGuard();

    expect(guard.inspect(buffer(bytes.subarray(0, firstEnd)), 0).decision).toBe('append');
    expect(guard.inspect(buffer(bytes.subarray(firstEnd, secondEnd)), firstEnd).decision).toBe(
      'append',
    );
    const completed = guard.inspect(buffer(bytes.subarray(secondEnd)), secondEnd, { final: true });
    expect(completed.decision).toBe('append');
    expect(completed.usage.declaredSamples).toBe(10);
  });

  it('deduplicates an identical supplemental moov and rejects a changed duplicate', () => {
    const bytes = moov([stsz(1)]);
    const guard = makeGuard();
    expect(
      guard.inspect(buffer(bytes), 9_000_000, { supplemental: true, canonical: true }).decision,
    ).toBe('append');
    expect(
      guard.inspect(buffer(bytes), 9_000_000, { supplemental: true, canonical: true }).decision,
    ).toBe('append');

    const changed = bytes.slice();
    changed[changed.byteLength - 1] = (changed[changed.byteLength - 1] ?? 0) ^ 0xff;
    const rejected = guard.inspect(buffer(changed), 9_000_000, {
      supplemental: true,
      canonical: true,
    });
    expect(rejected.decision).toBe('reject');
    expect(rejected.reason).toBe('invalid-structure');
  });

  it('rejects a supplemental moov overlapping a known top-level range', () => {
    const guard = makeGuard();
    guard.inspect(buffer(ftyp()), 0);
    const result = guard.inspect(buffer(moov([stsz(1)])), 4, { supplemental: true });
    expect(result.decision).toBe('reject');
    expect(result.reason).toBe('invalid-structure');
  });

  it('rejects a replayed canonical moov whose bytes changed', () => {
    const bytes = moov([stsz(1)]);
    const guard = makeGuard();
    expect(guard.inspect(buffer(bytes), 0, { final: true, canonical: true }).decision).toBe(
      'append',
    );

    const changed = bytes.slice();
    changed[changed.byteLength - 1] = (changed[changed.byteLength - 1] ?? 0) ^ 0xff;
    const result = guard.inspect(buffer(changed), 0, { final: true });
    expect(result.decision).toBe('reject');
    expect(result.reason).toBe('invalid-structure');
  });

  it('enforces the per-box and aggregate metadata budgets', () => {
    const tooLargeBox = makeGuard({ maxMetadataBoxBytes: 8 }).inspect(buffer(moov([stsz(1)])), 0, {
      final: true,
    });
    expect(tooLargeBox.reason).toBe('resource-limit');

    const tooMuchMetadata = makeGuard({ maxMetadataBytes: 8 }).inspect(buffer(ftyp()), 0, {
      final: true,
    });
    expect(tooMuchMetadata.reason).toBe('resource-limit');
  });

  it('rejects classic sample tables combined with fragment samples', () => {
    const bytes = join(
      moov([stsz(1)]),
      box('moof', box('traf', join(fullBox('tfhd', view32(1)), trun(1)))),
    );
    const result = inspect(bytes, 0, { final: true });
    expect(result.decision).toBe('reject');
    expect(result.reason).toBe('unsupported-structure');
  });

  it('rejects malformed ftyp brand tables', () => {
    for (const payload of [new Uint8Array(4), new Uint8Array(9)]) {
      const result = inspect(box('ftyp', payload), 0, { final: true });
      expect(result.decision).toBe('reject');
      expect(result.reason).toBe('invalid-structure');
    }
  });

  it('rejects unsupported sidx versions, size mismatches, and entry budgets', () => {
    const payload = (count: number) =>
      join(
        view32(1),
        view32(1),
        view32(0),
        view32(0),
        new Uint8Array(2),
        new Uint8Array([count >>> 8, count & 0xff]),
        new Uint8Array(count * 12),
      );

    const versionTwo = inspect(fullBox('sidx', payload(1), 2), 0, { final: true });
    expect(versionTwo.reason).toBe('unsupported-structure');

    const oversized = inspect(fullBox('sidx', join(payload(1), new Uint8Array(1))), 0, {
      final: true,
    });
    expect(oversized.reason).toBe('invalid-structure');

    const overBudget = makeGuard({ maxTableEntries: 1 }).inspect(
      buffer(fullBox('sidx', payload(2))),
      0,
      { final: true },
    );
    expect(overBudget.reason).toBe('resource-limit');
  });

  it('rejects malformed tkhd versions and truncated track IDs', () => {
    const tkhd = new Uint8Array(20);
    new DataView(tkhd.buffer).setUint32(8, 1);
    const wrongVersion = box(
      'moov',
      join(fullBox('mvhd', new Uint8Array(16)), box('trak', fullBox('tkhd', tkhd, 2))),
    );
    expect(inspect(wrongVersion, 0, { final: true }).reason).toBe('unsupported-structure');

    const truncated = box(
      'moov',
      join(fullBox('mvhd', new Uint8Array(16)), box('trak', fullBox('tkhd', new Uint8Array(4)))),
    );
    expect(inspect(truncated, 0, { final: true }).reason).toBe('invalid-structure');
  });

  it('rejects non-zero meta versions and malformed ilst children', () => {
    const metadata = (item: Bytes) =>
      box('moov', join(fullBox('mvhd', new Uint8Array(16)), track(1, stsz(1)), item));

    const badVersion = metadata(box('udta', fullBox('meta', new Uint8Array(4), 1)));
    expect(inspect(badVersion, 0, { final: true }).reason).toBe('unsupported-structure');

    const shortData = metadata(
      box('udta', box('meta', join(new Uint8Array(4), box('ilst', box('©nam', box('data')))))),
    );
    expect(inspect(shortData, 0, { final: true }).reason).toBe('invalid-structure');

    const badMean = metadata(
      box(
        'udta',
        box(
          'meta',
          join(
            new Uint8Array(4),
            box('ilst', box('©nam', fullBox('mean', new TextEncoder().encode('x'), 1))),
          ),
        ),
      ),
    );
    expect(inspect(badMean, 0, { final: true }).reason).toBe('unsupported-structure');
  });

  it('rejects malformed stz2 tables and duplicate sample tables', () => {
    const cases: Bytes[] = [
      fullBox('stz2', new Uint8Array(8), 1),
      fullBox('stz2', new Uint8Array(4)),
      stz2(2, 5),
      fullBox('stz2', join(new Uint8Array([0, 0, 0, 4]), view32(2), new Uint8Array(2))),
    ];
    for (const table of cases) {
      const result = inspect(moov([table]), 0, { final: true });
      expect(result.decision).toBe('reject');
      expect(['invalid-structure', 'unsupported-structure']).toContain(result.reason);
    }

    const overBudget = makeGuard({ maxTableEntries: 1 }).inspect(buffer(moov([stz2(2)])), 0, {
      final: true,
    });
    expect(overBudget.reason).toBe('resource-limit');

    expect(inspect(moov([join(stsz(1), stsz(1))]), 0, { final: true }).reason).toBe(
      'invalid-structure',
    );
    expect(inspect(moov([join(stz2(1), stz2(1))]), 0, { final: true }).reason).toBe(
      'invalid-structure',
    );
  });

  it('rejects sample-description limits and malformed avc1/mp4a entries', () => {
    const tooManyDescriptions = moov([stsz(1)]);
    new DataView(tooManyDescriptions.buffer).setUint32(locate(tooManyDescriptions, 'stsd') + 8, 2);
    expect(
      makeGuard({ maxSampleDescriptions: 1 }).inspect(buffer(tooManyDescriptions), 0, {
        final: true,
      }).reason,
    ).toBe('resource-limit');

    const shortAvc1 = moov([stsz(1)]);
    new DataView(shortAvc1.buffer).setUint32(locate(shortAvc1, 'avc1') - 4, 20);
    expect(inspect(shortAvc1, 0, { final: true }).reason).toBe('invalid-structure');

    const badAudioVersion = moov([stsz(1)], [1], false, ['soun']);
    new DataView(badAudioVersion.buffer).setUint16(locate(badAudioVersion, 'mp4a') + 12, 1);
    expect(inspect(badAudioVersion, 0, { final: true }).reason).toBe('unsupported-structure');
  });

  it('rejects unsupported ctts and sbgp tables', () => {
    const cttsVersionTwo = fullBox('ctts', join(view32(1), new Uint8Array(8)), 2);
    expect(inspect(moov([join(stsz(1), cttsVersionTwo)]), 0, { final: true }).reason).toBe(
      'unsupported-structure',
    );

    const cttsSizeMismatch = fullBox('ctts', join(view32(1), new Uint8Array(4)));
    expect(inspect(moov([join(stsz(1), cttsSizeMismatch)]), 0, { final: true }).reason).toBe(
      'invalid-structure',
    );

    const sbgpWrongType = fullBox(
      'sbgp',
      join(new TextEncoder().encode('seig'), view32(1), new Uint8Array(8)),
    );
    expect(inspect(moov([join(stsz(1), sbgpWrongType)]), 0, { final: true }).reason).toBe(
      'unsupported-structure',
    );

    const sbgpVersionTwo = fullBox(
      'sbgp',
      join(new TextEncoder().encode('roll'), view32(1), view32(1), new Uint8Array(8)),
      2,
    );
    expect(inspect(moov([join(stsz(1), sbgpVersionTwo)]), 0, { final: true }).reason).toBe(
      'unsupported-structure',
    );

    const sbgpSizeMismatch = fullBox(
      'sbgp',
      join(new TextEncoder().encode('roll'), view32(1), view32(4)),
    );
    expect(inspect(moov([join(stsz(1), sbgpSizeMismatch)]), 0, { final: true }).reason).toBe(
      'invalid-structure',
    );
  });

  it('accepts sgpd version-one default and per-entry lengths and rejects bad lengths', () => {
    const sharedLength = fullBox(
      'sgpd',
      join(new TextEncoder().encode('roll'), view32(2), view32(1), new Uint8Array(2)),
      1,
    );
    expect(inspect(moov([join(stsz(1), sharedLength)]), 0, { final: true }).decision).toBe(
      'append',
    );

    const perEntryLength = fullBox(
      'sgpd',
      join(new TextEncoder().encode('roll'), view32(0), view32(1), view32(2), new Uint8Array(2)),
      1,
    );
    expect(inspect(moov([join(stsz(1), perEntryLength)]), 0, { final: true }).decision).toBe(
      'append',
    );

    const badSharedLength = fullBox(
      'sgpd',
      join(new TextEncoder().encode('roll'), view32(3), view32(0)),
      1,
    );
    expect(inspect(moov([join(stsz(1), badSharedLength)]), 0, { final: true }).reason).toBe(
      'unsupported-structure',
    );

    const badEntryLength = fullBox(
      'sgpd',
      join(new TextEncoder().encode('roll'), view32(0), view32(1), view32(4), new Uint8Array(4)),
      1,
    );
    expect(inspect(moov([join(stsz(1), badEntryLength)]), 0, { final: true }).reason).toBe(
      'unsupported-structure',
    );
  });

  it('accepts valid tfra tables and rejects unsupported or inconsistent ones', () => {
    const tfra = (version = 0, sizes = 0, count = 0, extra = 0): Bytes => {
      const width =
        (version === 1 ? 16 : 8) +
        ((sizes >>> 4) & 3) +
        1 +
        ((sizes >>> 2) & 3) +
        1 +
        (sizes & 3) +
        1;
      return fullBox(
        'tfra',
        join(
          view32(1),
          new Uint8Array(3),
          new Uint8Array([sizes]),
          view32(count),
          new Uint8Array(count * width + extra),
        ),
        version,
      );
    };

    expect(inspect(box('mfra', tfra()), 0, { final: true }).decision).toBe('append');
    expect(inspect(box('mfra', tfra(0, 0, 1)), 0, { final: true }).decision).toBe('append');

    expect(inspect(box('mfra', tfra(2)), 0, { final: true }).reason).toBe('unsupported-structure');
    expect(
      inspect(box('mfra', fullBox('tfra', new Uint8Array(4))), 0, { final: true }).reason,
    ).toBe('unsupported-structure');

    const truncatedEntries = fullBox(
      'tfra',
      join(view32(1), new Uint8Array(3), new Uint8Array([0]), view32(1)),
    );
    expect(inspect(box('mfra', truncatedEntries), 0, { final: true }).reason).toBe(
      'invalid-structure',
    );
  });

  it('rejects non-zero dref versions', () => {
    const dref = fullBox('dref', join(view32(1), fullBox('url ', new Uint8Array(), 0, 1)), 1);
    const bytes = moov([stsz(1)], undefined, false, undefined, undefined, box('dinf', dref));
    expect(inspect(bytes, 0, { final: true }).reason).toBe('unsupported-structure');
  });

  it('accepts valid elst tables and rejects unsupported or inconsistent ones', () => {
    const valid = moovWithExtraTrakBox(
      box('edts', fullBox('elst', join(view32(1), new Uint8Array(12)))),
    );
    expect(inspect(valid, 0, { final: true }).decision).toBe('append');

    const wrongVersion = moovWithExtraTrakBox(
      box('edts', fullBox('elst', join(view32(0), new Uint8Array()), 2)),
    );
    expect(inspect(wrongVersion, 0, { final: true }).reason).toBe('unsupported-structure');

    const sizeMismatch = moovWithExtraTrakBox(box('edts', fullBox('elst', view32(1))));
    expect(inspect(sizeMismatch, 0, { final: true }).reason).toBe('invalid-structure');
  });

  it('rejects malformed avcC parameter-set tables', () => {
    const prefix = new Uint8Array([1, 66, 0, 30, 0xff]);
    const avcC = (payload: Bytes) => box('avcC', payload);
    const withAvcC = (payload: Bytes) =>
      moov([stsz(1)], undefined, false, undefined, avcC(payload));

    expect(inspect(withAvcC(new Uint8Array(6)), 0, { final: true }).reason).toBe(
      'invalid-structure',
    );
    expect(inspect(withAvcC(join(prefix, new Uint8Array([1]))), 0, { final: true }).reason).toBe(
      'invalid-structure',
    );
    expect(
      inspect(withAvcC(join(prefix, new Uint8Array([1, 0, 3, 0x67]))), 0, { final: true }).reason,
    ).toBe('invalid-structure');
    expect(
      inspect(withAvcC(join(prefix, new Uint8Array([1, 0, 1, 0x67, 1]))), 0, { final: true })
        .reason,
    ).toBe('invalid-structure');

    const twoParameterSets = withAvcC(join(prefix, new Uint8Array([1, 0, 1, 0x67, 1, 0, 1, 0x68])));
    expect(
      makeGuard({ maxTableEntries: 1 }).inspect(buffer(twoParameterSets), 0, { final: true })
        .reason,
    ).toBe('resource-limit');
  });

  it('validates extended language tags and their grammar', () => {
    const elng = (value: string, version = 0, flags = 0) =>
      fullBox('elng', new TextEncoder().encode(value), version, flags);
    const inMdia = (value: Bytes) =>
      moov([stsz(1)], undefined, false, undefined, undefined, undefined, value);

    expect(inspect(inMdia(elng('en-US-x-test')), 0, { final: true }).decision).toBe('append');

    const invalidTags: Array<[string, string]> = [
      ['-FR', 'invalid-structure'],
      ['f', 'unsupported-structure'],
      ['fr-', 'invalid-structure'],
      ['1r-FR', 'unsupported-structure'],
      ['fr-F$', 'unsupported-structure'],
      ['fr-abcdefghi', 'unsupported-structure'],
    ];
    for (const [label, reason] of invalidTags) {
      const result = inspect(inMdia(elng(label)), 0, { final: true });
      expect(result.decision, label).toBe('reject');
      expect(result.reason, label).toBe(reason);
    }
    const empty = inspect(inMdia(fullBox('elng', new Uint8Array())), 0, { final: true });
    expect(empty.reason).toBe('unsupported-structure');
    expect(inspect(inMdia(elng('fr-FR', 1)), 0, { final: true }).reason).toBe(
      'unsupported-structure',
    );
    expect(inspect(inMdia(elng('fr-FR', 0, 1)), 0, { final: true }).reason).toBe(
      'unsupported-structure',
    );
  });

  it('accepts bounded esds descriptor trees and rejects malformed ones', () => {
    const esds = (payload: Bytes, version = 0) => fullBox('esds', payload, version);
    const audio = (payload: Bytes, version = 0) =>
      moov([stsz(1)], [1], false, ['soun'], esds(payload, version));

    expect(
      inspect(audio(esdsDescriptor(3, new Uint8Array([0, 0, 0]))), 0, { final: true }).decision,
    ).toBe('append');
    expect(
      inspect(
        audio(
          esdsDescriptor(3, join(new Uint8Array([0, 0, 0]), esdsDescriptor(4, new Uint8Array(13)))),
        ),
        0,
        { final: true },
      ).decision,
    ).toBe('append');
    expect(
      inspect(
        audio(
          esdsDescriptor(
            3,
            join(
              new Uint8Array([0, 0, 0]),
              esdsDescriptor(4, join(new Uint8Array(13), esdsDescriptor(5, new Uint8Array([0])))),
            ),
          ),
        ),
        0,
        { final: true },
      ).decision,
    ).toBe('append');

    expect(
      inspect(audio(esdsDescriptor(3, new Uint8Array([0, 0, 0])), 1), 0, { final: true }).reason,
    ).toBe('unsupported-structure');
    expect(inspect(audio(esdsDescriptor(4, new Uint8Array(13))), 0, { final: true }).reason).toBe(
      'unsupported-structure',
    );
    expect(
      inspect(
        audio(
          join(
            esdsDescriptor(3, new Uint8Array([0, 0, 0])),
            esdsDescriptor(3, new Uint8Array([0, 0, 0])),
          ),
        ),
        0,
        {
          final: true,
        },
      ).reason,
    ).toBe('unsupported-structure');
    expect(inspect(audio(new Uint8Array([3])), 0, { final: true }).reason).toBe(
      'invalid-structure',
    );
    expect(
      inspect(audio(new Uint8Array([3, 0x80, 0x80, 0x80, 0x80, 0x80])), 0, { final: true }).reason,
    ).toBe('invalid-structure');
    expect(inspect(audio(esdsDescriptor(3, new Uint8Array(2))), 0, { final: true }).reason).toBe(
      'invalid-structure',
    );
    expect(
      inspect(
        audio(
          esdsDescriptor(3, join(new Uint8Array([0, 0, 0]), esdsDescriptor(4, new Uint8Array(12)))),
        ),
        0,
        { final: true },
      ).reason,
    ).toBe('invalid-structure');
    expect(
      inspect(audio(esdsDescriptor(3, new Uint8Array([0, 0, 0x40]))), 0, { final: true }).reason,
    ).toBe('invalid-structure');

    const nineChildren = join(
      new Uint8Array([0, 0, 0]),
      ...Array.from({ length: 9 }, () => esdsDescriptor(6, new Uint8Array())),
    );
    expect(inspect(audio(esdsDescriptor(3, nineChildren)), 0, { final: true }).reason).toBe(
      'resource-limit',
    );
  });

  it('rejects truncated sidx headers and trailing bytes inside containers', () => {
    const truncated = inspect(fullBox('sidx', new Uint8Array(10)), 0, { final: true });
    expect(truncated.decision).toBe('reject');
    expect(truncated.reason).toBe('invalid-structure');

    const trailing = box(
      'moov',
      join(fullBox('mvhd', new Uint8Array(16)), track(1, stsz(1)), new Uint8Array(4)),
    );
    expect(inspect(trailing, 0, { final: true }).reason).toBe('invalid-structure');
  });

  it('enforces the track cap and rejects unknown fragment track IDs', () => {
    const tooManyTracks = makeGuard({ maxTracks: 1 }).inspect(buffer(moov([stsz(1), stsz(1)])), 0, {
      final: true,
    });
    expect(tooManyTracks.reason).toBe('resource-limit');

    const unknownFragmentTrack = join(
      moov([stsz(0)], [1], true),
      box('moof', box('traf', join(fullBox('tfhd', view32(2)), trun(1)))),
    );
    expect(inspect(unknownFragmentTrack, 0, { final: true }).reason).toBe('unsupported-structure');
  });

  it('rejects short meta boxes and container atoms directly under ilst', () => {
    const shortMeta = box(
      'moov',
      join(fullBox('mvhd', new Uint8Array(16)), track(1, stsz(1)), box('udta', box('meta'))),
    );
    expect(inspect(shortMeta, 0, { final: true }).reason).toBe('invalid-structure');

    const containerItem = box(
      'moov',
      join(
        fullBox('mvhd', new Uint8Array(16)),
        track(1, stsz(1)),
        box('udta', box('meta', join(new Uint8Array(4), box('ilst', box('trak'))))),
      ),
    );
    expect(inspect(containerItem, 0, { final: true }).reason).toBe('unsupported-structure');
  });

  it('rejects unsupported trun versions', () => {
    const bytes = join(
      moov([stsz(0)], [1], true),
      box('moof', box('traf', join(fullBox('tfhd', view32(1)), fullBox('trun', view32(1), 2)))),
    );
    expect(inspect(bytes, 0, { final: true }).reason).toBe('unsupported-structure');
  });

  it('enforces entry budgets for co64, sbgp, elst, and tfra tables', () => {
    const co64 = moov([join(stsz(1), fullBox('co64', join(view32(2), new Uint8Array(16))))]);
    expect(makeGuard({ maxTableEntries: 1 }).inspect(buffer(co64), 0, { final: true }).reason).toBe(
      'resource-limit',
    );

    const sbgp = moov([
      join(
        stsz(1),
        fullBox('sbgp', join(new TextEncoder().encode('roll'), view32(2), new Uint8Array(16))),
      ),
    ]);
    expect(makeGuard({ maxTableEntries: 1 }).inspect(buffer(sbgp), 0, { final: true }).reason).toBe(
      'resource-limit',
    );

    const elst = moovWithExtraTrakBox(
      box('edts', fullBox('elst', join(view32(2), new Uint8Array(24)))),
    );
    expect(makeGuard({ maxTableEntries: 1 }).inspect(buffer(elst), 0, { final: true }).reason).toBe(
      'resource-limit',
    );

    const tfra = box(
      'mfra',
      fullBox(
        'tfra',
        join(view32(1), new Uint8Array(3), new Uint8Array([0]), view32(2), new Uint8Array(22)),
      ),
    );
    expect(makeGuard({ maxTableEntries: 1 }).inspect(buffer(tfra), 0, { final: true }).reason).toBe(
      'resource-limit',
    );
  });

  it('rejects short and over-budget sgpd tables', () => {
    const short = moov([join(stsz(1), fullBox('sgpd', new Uint8Array(2)))]);
    expect(inspect(short, 0, { final: true }).reason).toBe('invalid-structure');

    const versionZero = moov([
      join(
        stsz(1),
        fullBox('sgpd', join(new TextEncoder().encode('roll'), view32(2), new Uint8Array(4))),
      ),
    ]);
    expect(
      makeGuard({ maxTableEntries: 1 }).inspect(buffer(versionZero), 0, { final: true }).reason,
    ).toBe('resource-limit');
  });

  it('rejects a dref with a declared but missing entry', () => {
    const bytes = moov(
      [stsz(1)],
      undefined,
      false,
      undefined,
      undefined,
      box('dinf', fullBox('dref', view32(1))),
    );
    expect(inspect(bytes, 0, { final: true }).reason).toBe('invalid-structure');
  });

  it('rejects a final short top-level header and enforces free-box budgets', () => {
    expect(makeGuard().inspect(buffer(new Uint8Array(4)), 0, { final: true }).reason).toBe(
      'invalid-structure',
    );

    const freeBudget = makeGuard({ maxMetadataBytes: 8 }).inspect(
      buffer(box('free', new Uint8Array(8))),
      0,
    );
    expect(freeBudget.reason).toBe('resource-limit');

    const visitedBudget = makeGuard({ maxVisitedBoxes: 1 }).inspect(
      buffer(join(box('mdat', new Uint8Array(8)), box('mdat', new Uint8Array(8)))),
      0,
    );
    expect(visitedBudget.reason).toBe('resource-limit');
  });

  it('completes a moov split across a header boundary and a payload boundary', () => {
    const bytes = moov([stsz(7)]);
    const guard = makeGuard();
    expect(guard.inspect(buffer(bytes.subarray(0, 3)), 0).decision).toBe('append');
    expect(guard.inspect(buffer(bytes.subarray(3, 8)), 3).decision).toBe('append');
    const completed = guard.inspect(buffer(bytes.subarray(8)), 8, { final: true });
    expect(completed.decision).toBe('append');
    expect(completed.usage.declaredSamples).toBe(7);
  });

  it('finishes an mdat split across two non-final inputs', () => {
    const mdat = box('mdat', new Uint8Array(16));
    const guard = makeGuard();
    expect(guard.inspect(buffer(mdat.subarray(0, 10)), 0).decision).toBe('append');
    const completed = guard.inspect(buffer(mdat.subarray(10)), 10, { final: true });
    expect(completed.decision).toBe('append');
    expect(completed.complete).toBe(true);
  });

  it('rejects a second moov even when it does not overlap the first', () => {
    const guard = makeGuard();
    expect(
      guard.inspect(buffer(moov([stsz(1)])), 9_000_000, { supplemental: true, canonical: true })
        .decision,
    ).toBe('append');
    const second = guard.inspect(buffer(moov([stsz(2)])), 10_000_000, {
      supplemental: true,
      canonical: true,
    });
    expect(second.reason).toBe('invalid-structure');
  });

  it('accepts a canonical replay and rejects a different-length supplemental moov', () => {
    const bytes = moov([stsz(1)]);
    const guard = makeGuard();
    expect(guard.inspect(buffer(bytes), 0, { final: true, canonical: true }).decision).toBe(
      'append',
    );
    expect(guard.inspect(buffer(bytes), 0, { final: true, canonical: true }).decision).toBe(
      'append',
    );

    const supplemental = makeGuard();
    supplemental.inspect(buffer(bytes), 9_000_000, { supplemental: true, canonical: true });
    const shorter = box('moov', new Uint8Array());
    const rejected = supplemental.inspect(buffer(shorter), 9_000_000, {
      supplemental: true,
      canonical: true,
    });
    expect(rejected.reason).toBe('invalid-structure');
  });
});
