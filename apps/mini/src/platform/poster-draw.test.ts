import { describe, expect, it, vi } from 'vitest';
import { coverCrop, fontString } from './poster-draw';
import { saveOutcomeOf } from './poster';

import { renderPoster as renderH5 } from './poster.h5';

describe('H5 poster preflight', () => {
  it.each(['decode', 'empty'])('prevents export after %s failure', async (reason) => {
    const ctx = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({} as CanvasRenderingContext2D);
    const save = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL');
    vi.stubGlobal(
      'Image',
      class {
        naturalWidth = 0;
        naturalHeight = 100;
        onload = () => {};
        onerror = () => {};
        set src(_s: string) {
          if (reason === 'empty') this.onload();
          else this.onerror();
        }
      },
    );
    try {
      await expect(
        renderH5('poster', () => ({ width: 10, height: 10, ops: [] }), { code: 'mock-code' }),
      ).rejects.toThrow('小程序码');
      expect(save).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      ctx.mockRestore();
      save.mockRestore();
    }
  });
});

describe('fontString', () => {
  it('is a canvas font shorthand', () => {
    expect(fontString({ size: 30, weight: 'bold' })).toBe('bold 30px sans-serif');
    expect(fontString({ size: 24, weight: 'normal' })).toBe('24px sans-serif');
  });
});

describe('coverCrop', () => {
  it('crops a wide picture to the middle of a square', () => {
    expect(coverCrop({ width: 200, height: 100 }, 50, 50)).toEqual({
      sx: 50,
      sy: 0,
      sw: 100,
      sh: 100,
    });
  });

  it('crops a tall picture to the middle of a square', () => {
    expect(coverCrop({ width: 100, height: 300 }, 50, 50)).toEqual({
      sx: 0,
      sy: 100,
      sw: 100,
      sh: 100,
    });
  });
});

describe('saveOutcomeOf', () => {
  it.each([
    [{ errMsg: 'saveImageToPhotosAlbum:fail auth deny' }, 'denied'],
    [{ errMsg: 'saveImageToPhotosAlbum:fail auth denied' }, 'denied'],
    [{ errMsg: 'saveImageToPhotosAlbum:fail authorize no response' }, 'denied'],
    [{ errMsg: 'saveImageToPhotosAlbum:fail privacy permission is not authorized' }, 'privacy'],
    [{ errMsg: 'saveImageToPhotosAlbum:fail cancel' }, 'cancelled'],
    [{ errMsg: 'saveImageToPhotosAlbum:fail file not exists' }, 'failed'],
  ] as const)('%o → %s', (error, outcome) => {
    expect(saveOutcomeOf(error)).toBe(outcome);
  });
});
