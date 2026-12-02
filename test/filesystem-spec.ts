import { describe, it, beforeEach, expect } from 'vitest';
import { wrappedFs as fs } from '../src/wrapped-fs.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createSymlinkedApp } from './util/createSymlinkedApp.js';
import { TEST_APPS_DIR } from './util/constants.js';
import { CrawledFileType } from '../src/crawlfs.js';
import { Filesystem, FilesystemEntry, FilesystemFileEntry } from '../src/filesystem.js';
import {
  createPackage,
  createPackageWithOptions,
  extractFile,
  getRawHeader,
  listPackage,
  statFile,
  uncacheAll,
} from '../src/asar.js';
import { useTmpDir } from './util/tmpDir.js';

describe('filesystem', () => {
  beforeEach(() => {
    fs.rmSync(TEST_APPS_DIR, { recursive: true, force: true });
  });

  it('should does not throw an error when the src path includes a symbol link', async () => {
    const { appPath, varPath } = await createSymlinkedApp('filesystem');
    const filesystem = new Filesystem(varPath);
    expect(() => {
      filesystem.insertLink(path.join(appPath, 'file.txt'), false);
    }).not.toThrow();
  });

  describe('tree operations', () => {
    const { testRunDir, tmpDir, createFixture } = useTmpDir(uncacheAll);

    it('should handle getFile with followLinks=false', async () => {
      if (process.platform === 'win32') return;
      const src = tmpDir('follow-links-false');
      fs.writeFileSync(path.join(src, 'target.txt'), 'content');
      fs.symlinkSync('target.txt', path.join(src, 'link.txt'));

      const dest = path.join(testRunDir, 'follow-links.asar');
      await createPackage(src, dest);

      const stat = statFile(dest, 'link.txt', false);
      expect('link' in stat).toBe(true);

      const statFollowed = statFile(dest, 'link.txt', true);
      expect('link' in statFollowed).toBe(false);
    });

    it('should not add missing paths to the archive listing when a lookup fails', async () => {
      const src = createFixture('lookup-read-only', { 'dir/file.txt': 'content' });
      const dest = path.join(testRunDir, 'lookup-read-only.asar');
      await createPackage(src, dest);

      const before = listPackage(dest, { isPack: false });
      expect(() => statFile(dest, path.join('missing', 'nested', 'x.txt'))).toThrow(
        /was not found in this archive/,
      );
      expect(() => extractFile(dest, path.join('dir', 'missing', 'x.txt'))).toThrow(
        /was not found in this archive/,
      );
      expect(listPackage(dest, { isPack: false })).toEqual(before);
    });

    it('should not resolve Object.prototype members as archive entries', async () => {
      const src = createFixture('lookup-prototype', { 'dir/file.txt': 'content' });
      const dest = path.join(testRunDir, 'lookup-prototype.asar');
      await createPackage(src, dest);

      expect(() => statFile(dest, 'toString')).toThrow(/"toString" was not found in this archive/);
      expect(() => statFile(dest, path.join('dir', 'hasOwnProperty'))).toThrow(
        /was not found in this archive/,
      );
      expect(() => statFile(dest, path.join('constructor', 'x.txt'))).toThrow(
        /was not found in this archive/,
      );
    });

    it('should list files with isPack option showing pack/unpack state', async () => {
      const src = createFixture('pack-list', {
        'packed.txt': 'packed',
        'unpacked.node': 'native',
      });
      const dest = path.join(testRunDir, 'pack-list.asar');
      await createPackageWithOptions(src, dest, { unpack: '*.node' });

      const list = listPackage(dest, { isPack: true });
      const packedEntry = list.find((l) => l.includes('packed.txt'));
      const unpackedEntry = list.find((l) => l.includes('unpacked.node'));
      expect(packedEntry).toMatch(/pack\s+:/);
      expect(unpackedEntry).toMatch(/unpack\s*:/);
    });

    it('getRawHeader should return parseable header', async () => {
      const src = createFixture('raw-header', {
        'file1.txt': 'hello',
        'dir/file2.txt': 'world',
      });
      const dest = path.join(testRunDir, 'raw-header.asar');
      await createPackage(src, dest);

      const { header, headerString, headerSize } = getRawHeader(dest);
      expect(headerSize).toBeGreaterThan(0);
      expect(headerString).toBeTruthy();
      expect(header.files).toBeDefined();
      expect(JSON.parse(headerString)).toEqual(header);
    });

    it('should read and stat paths more than one level below a directory symlink', async () => {
      if (process.platform === 'win32') return;
      const src = createFixture('nested-dir-link', {
        'real/g.txt': 'top',
        'real/sub/f.txt': 'hi\n',
        'real/sub/deeper/h.txt': 'deep',
      });
      fs.symlinkSync('real', path.join(src, 'linkdir'));
      const dest = path.join(testRunDir, 'nested-dir-link.asar');
      await createPackage(src, dest);

      expect(extractFile(dest, path.join('linkdir', 'sub', 'f.txt')).toString()).toBe('hi\n');
      expect(extractFile(dest, path.join('linkdir', 'sub', 'deeper', 'h.txt')).toString()).toBe(
        'deep',
      );
      expect(statFile(dest, path.join('linkdir', 'sub', 'f.txt'))).toEqual(
        statFile(dest, path.join('real', 'sub', 'f.txt')),
      );
      expect(statFile(dest, path.join('linkdir', 'sub'))).toEqual(
        statFile(dest, path.join('real', 'sub')),
      );
      // followLinks=false only applies to the last component, like lstat
      expect(statFile(dest, path.join('linkdir', 'sub', 'f.txt'), false)).toEqual(
        statFile(dest, path.join('real', 'sub', 'f.txt')),
      );
      expect(() => statFile(dest, path.join('linkdir', 'sub', 'missing.txt'))).toThrow(
        /was not found in this archive/,
      );
    });

    it.skipIf(process.platform === 'win32')(
      'reads unpacked files through archive symlinks',
      async () => {
        const src = createFixture('unpacked-dir-link', { 'real/sub/file.bin': 'payload' });
        fs.symlinkSync('real', path.join(src, 'alias'));
        fs.symlinkSync(path.join('alias', 'sub', 'file.bin'), path.join(src, 'file-link'));
        const dest = path.join(testRunDir, 'unpacked-dir-link.asar');
        await createPackageWithOptions(src, dest, { unpack: '*.bin' });

        const actual = path.join('real', 'sub', 'file.bin');
        expect(statFile(dest, actual)).toMatchObject({ unpacked: true });
        expect(extractFile(dest, actual).toString()).toBe('payload');
        expect(extractFile(dest, path.join('alias', 'sub', 'file.bin'), false).toString()).toBe(
          'payload',
        );
        expect(extractFile(dest, 'file-link').toString()).toBe('payload');
        expect(() => extractFile(dest, 'file-link', false)).toThrow(/directory or link/);
      },
    );

    it('should resolve a directory symlink whose target is under another symlink', async () => {
      if (process.platform === 'win32') return;
      const src = createFixture('chained-dir-link', {
        'real/sub/f.txt': 'hi',
        'real/sub/deeper/h.txt': 'deep',
      });
      fs.symlinkSync('real', path.join(src, 'a'));
      fs.symlinkSync(path.join('a', 'sub'), path.join(src, 'b'));
      fs.symlinkSync(path.join('b', 'deeper'), path.join(src, 'c'));
      const dest = path.join(testRunDir, 'chained-dir-link.asar');
      await createPackage(src, dest);

      expect(statFile(dest, 'b', false)).toEqual({ link: path.join('a', 'sub') });
      expect(extractFile(dest, path.join('b', 'f.txt')).toString()).toBe('hi');
      expect(extractFile(dest, path.join('b', 'deeper', 'h.txt')).toString()).toBe('deep');
      expect(extractFile(dest, path.join('c', 'h.txt')).toString()).toBe('deep');
    });

    it('should read a file link whose target goes back through the same directory symlink', async () => {
      if (process.platform === 'win32') return;
      const src = createFixture('same-dir-link-twice', { 'd/y.txt': 'why' });
      fs.symlinkSync('d', path.join(src, 'a'));
      // stored as a/y.txt, so reading a/x.txt walks through `a` twice
      fs.symlinkSync(path.join('..', 'a', 'y.txt'), path.join(src, 'd', 'x.txt'));
      const dest = path.join(testRunDir, 'same-dir-link-twice.asar');
      await createPackage(src, dest);

      expect(statFile(dest, path.join('d', 'x.txt'), false)).toEqual({
        link: path.join('a', 'y.txt'),
      });
      expect(extractFile(dest, path.join('a', 'x.txt')).toString()).toBe('why');
      expect(statFile(dest, path.join('a', 'x.txt'))).toEqual(
        statFile(dest, path.join('d', 'y.txt')),
      );
    });

    it('should read a file link that goes through a second symlink to the same directory', async () => {
      if (process.platform === 'win32') return;
      const src = createFixture('two-links-one-dir', { 'd/y.txt': 'why' });
      fs.symlinkSync('d', path.join(src, 'a'));
      fs.symlinkSync('d', path.join(src, 'b'));
      fs.symlinkSync(path.join('..', 'b', 'y.txt'), path.join(src, 'd', 'x.txt'));
      const dest = path.join(testRunDir, 'two-links-one-dir.asar');
      await createPackage(src, dest);

      expect(statFile(dest, path.join('d', 'x.txt'), false)).toEqual({
        link: path.join('b', 'y.txt'),
      });
      expect(extractFile(dest, path.join('a', 'x.txt')).toString()).toBe('why');
      expect(extractFile(dest, path.join('b', 'x.txt')).toString()).toBe('why');
      expect(statFile(dest, path.join('a', 'x.txt'))).toEqual(
        statFile(dest, path.join('d', 'y.txt')),
      );
    });

    it('should still read paths directly below a directory symlink and plain paths', async () => {
      if (process.platform === 'win32') return;
      const { testPath } = await createSymlinkedApp('nested-dir-link-regression');
      const dest = path.join(testRunDir, 'nested-dir-link-regression.asar');
      await createPackage(testPath, dest);
      const listing = listPackage(dest, { isPack: false });

      expect(extractFile(dest, path.join('var', 'file.txt')).toString()).toBe('hello world');
      expect(extractFile(dest, path.join('private', 'var', 'file.txt')).toString()).toBe(
        'hello world',
      );
      expect(extractFile(dest, path.join('private', 'var', 'app', 'file.txt')).toString()).toBe(
        'hello world',
      );
      // var -> private/var, then app/file.txt -> ../file.txt
      expect(extractFile(dest, path.join('var', 'app', 'file.txt')).toString()).toBe('hello world');
      expect(statFile(dest, 'var', false)).toEqual({ link: path.join('private', 'var') });
      expect(listPackage(dest, { isPack: false })).toEqual(listing);
    });

    it('should handle deeply nested directories', async () => {
      const parts = Array.from({ length: 20 }, (_, i) => `d${i}`);
      const deepPath = parts.join('/');
      const src = createFixture('deep-nest', { [`${deepPath}/file.txt`]: 'deep' });
      const dest = path.join(testRunDir, 'deep-nest.asar');
      await createPackage(src, dest);
      const extractPath = path.join(...parts, 'file.txt');
      expect(extractFile(dest, extractPath).toString()).toBe('deep');
    });
  });

  describe('insertFile', () => {
    it('should hash the stream when the file at the path does not match the header size', async () => {
      const src = path.join(TEST_APPS_DIR, 'insert-file-size-mismatch');
      const p = path.join(src, 'file.txt');
      await fs.mkdirp(src);
      await fs.writeFile(p, 'on-disk content with a different size');

      const streamContent = 'stream content';
      const filesystem = new Filesystem(src);
      const file: CrawledFileType = {
        type: 'file',
        stat: { mode: 0o644, size: streamContent.length },
      };
      await filesystem.insertFile(
        p,
        () => Readable.from([Buffer.from(streamContent)]),
        false,
        file,
      );

      const node = filesystem.getFile('file.txt') as FilesystemFileEntry;
      expect(node.integrity.hash).toEqual(createHash('sha256').update(streamContent).digest('hex'));
      expect(file.cachedBuffer).toBeUndefined();
    });
  });

  describe('symlink recursion protection', () => {
    function createFilesystemWithHeader(header: FilesystemEntry): Filesystem {
      const filesystem = new Filesystem('/tmp/fake-asar');
      filesystem.setHeader(header, 0);
      return filesystem;
    }

    it('should detect direct circular symlink (A → B → A) in getFile', () => {
      // dirA/fileA is a symlink to dirB/fileB, and dirB/fileB is a symlink to dirA/fileA
      const header: FilesystemEntry = {
        files: {
          dirA: {
            files: {
              fileA: { link: 'dirB/fileB' },
            },
          },
          dirB: {
            files: {
              fileB: { link: 'dirA/fileA' },
            },
          },
        },
      };
      const filesystem = createFilesystemWithHeader(header);
      expect(() => filesystem.getFile('dirA/fileA')).toThrow(/circular symlink detected/);
    });

    it('should detect circular symlink chain (A → B → C → A) in getFile', () => {
      const header: FilesystemEntry = {
        files: {
          dirA: {
            files: {
              fileA: { link: 'dirB/fileB' },
            },
          },
          dirB: {
            files: {
              fileB: { link: 'dirC/fileC' },
            },
          },
          dirC: {
            files: {
              fileC: { link: 'dirA/fileA' },
            },
          },
        },
      };
      const filesystem = createFilesystemWithHeader(header);
      expect(() => filesystem.getFile('dirA/fileA')).toThrow(/circular symlink detected/);
    });

    it('should detect self-referencing symlink in getFile', () => {
      const header: FilesystemEntry = {
        files: {
          dir: {
            files: {
              file: { link: 'dir/file' },
            },
          },
        },
      };
      const filesystem = createFilesystemWithHeader(header);
      expect(() => filesystem.getFile('dir/file')).toThrow(/circular symlink detected/);
    });

    it('should detect circular symlink in getNode via directory link', () => {
      // A directory that is a symlink creating a cycle
      const header: FilesystemEntry = {
        files: {
          dirA: { link: 'dirB' },
          dirB: { link: 'dirA' },
        },
      };
      const filesystem = createFilesystemWithHeader(header);
      expect(() => filesystem.getNode('dirA/somefile')).toThrow(
        /circular symlink detected|too many levels of symbolic links/,
      );
    });

    it('should detect a directory symlink cycle above the parent directory', () => {
      const header: FilesystemEntry = {
        files: {
          dirA: { link: 'dirB' },
          dirB: { link: 'dirA' },
          grow: { link: 'grow/sub' },
        },
      };
      const filesystem = createFilesystemWithHeader(header);
      expect(() => filesystem.getFile(path.join('dirA', 'sub', 'file'))).toThrow(
        /circular symlink detected|too many levels of symbolic links/,
      );
      expect(() => filesystem.getFile(path.join('grow', 'sub', 'file'))).toThrow(
        /circular symlink detected|too many levels of symbolic links/,
      );
    });

    it('should resolve a directory symlink to its own parent a finite number of times', () => {
      const file: FilesystemEntry = {
        unpacked: false,
        executable: false,
        offset: '0',
        size: 10,
        integrity: { algorithm: 'SHA256', hash: 'abc', blockSize: 0, blocks: [] },
      };
      const header: FilesystemEntry = {
        files: { dir: { files: { self: { link: 'dir' }, file } } },
      };
      const filesystem = createFilesystemWithHeader(header);
      expect(filesystem.getFile(path.join('dir', 'self', 'self', 'self', 'file'))).toBe(file);
    });

    it('should enforce max symlink depth limit in getFile', () => {
      // Build a chain of 50 symlinks: file0 → file1 → file2 → ... → file49 → file50 (not a link)
      // This exceeds the 40 depth limit
      const files: Record<string, any> = {};
      for (let i = 0; i < 50; i++) {
        files[`file${i}`] = { link: `file${i + 1}` };
      }
      files['file50'] = {
        unpacked: false,
        executable: false,
        offset: '0',
        size: 10,
        integrity: { algorithm: 'SHA256', hash: 'abc', blockSize: 0, blocks: [] },
      };
      const header: FilesystemEntry = { files };
      const filesystem = createFilesystemWithHeader(header);
      expect(() => filesystem.getFile('file0')).toThrow(/too many levels of symbolic links/);
    });

    it('should resolve symlinks within the depth limit', () => {
      // Build a chain of 5 symlinks: file0 → file1 → ... → file5 (real file)
      const files: Record<string, any> = {};
      for (let i = 0; i < 5; i++) {
        files[`file${i}`] = { link: `file${i + 1}` };
      }
      files['file5'] = {
        unpacked: false,
        executable: false,
        offset: '0',
        size: 10,
        integrity: { algorithm: 'SHA256', hash: 'abc', blockSize: 0, blocks: [] },
      };
      const header: FilesystemEntry = { files };
      const filesystem = createFilesystemWithHeader(header);
      const result = filesystem.getFile('file0');
      expect(result).toBeDefined();
      expect('size' in result).toBe(true);
    });

    it('should not follow symlinks when followLinks is false', () => {
      const header: FilesystemEntry = {
        files: {
          dirA: {
            files: {
              fileA: { link: 'dirB/fileB' },
            },
          },
          dirB: {
            files: {
              fileB: { link: 'dirA/fileA' },
            },
          },
        },
      };
      const filesystem = createFilesystemWithHeader(header);
      // Should not throw because we're not following links
      const result = filesystem.getFile('dirA/fileA', false);
      expect(result).toBeDefined();
      expect('link' in result).toBe(true);
    });
  });

  describe('insertLink symlink validation', () => {
    it('should reject symlinks that resolve outside the package via deeply nested traversal', () => {
      const src = '/package';
      const filesystem = new Filesystem(src);
      expect(() => {
        filesystem.insertLink(
          path.join(src, 'a', 'b', 'link'),
          false,
          path.join(src, 'a', 'b'), // parentPath
          '../../../etc/passwd', // symlink traverses out of /package
          src,
        );
      }).toThrow('links out of the package');
    });

    it('should reject symlinks that traverse out via normalized path (e.g. valid/../../../etc/passwd)', () => {
      const src = '/package';
      const filesystem = new Filesystem(src);
      expect(() => {
        filesystem.insertLink(
          path.join(src, 'link'),
          false,
          path.join(src, 'subdir'), // parentPath
          'valid/../../../etc/passwd', // symlink that normalizes to ../../etc/passwd
          src,
        );
      }).toThrow('links out of the package');
    });

    it('should reject symlinks that directly traverse out with ..', () => {
      const src = '/package';
      const filesystem = new Filesystem(src);
      expect(() => {
        filesystem.insertLink(path.join(src, 'link'), false, src, '../../etc/passwd', src);
      }).toThrow('links out of the package');
    });

    it('should allow symlinks that stay within the package', () => {
      const src = '/package';
      const filesystem = new Filesystem(src);
      expect(() => {
        filesystem.insertLink(
          path.join(src, 'link'),
          false,
          path.join(src, 'subdir'), // parentPath
          '../other-file.txt', // resolves to /package/other-file.txt
          src,
        );
      }).not.toThrow();
    });

    it('should allow symlinks to files in subdirectories', () => {
      const src = '/package';
      const filesystem = new Filesystem(src);
      expect(() => {
        filesystem.insertLink(path.join(src, 'link'), false, src, 'subdir/file.txt', src);
      }).not.toThrow();
    });

    it('should store an absolute symlink target pointing inside the package as a correct in-package relative link', () => {
      const src = '/package';
      const filesystem = new Filesystem(src);
      // Absolute target that points back inside the package. With path.join this
      // was mangled into a broken relative link (e.g. "subdir/package/..."),
      // because join swallowed the leading separator of the absolute target.
      const link = filesystem.insertLink(
        path.join(src, 'subdir', 'link'),
        false,
        path.join(src, 'subdir'), // parentPath
        path.join(src, 'inner', 'file.txt'), // absolute target inside the package
        src,
      );
      expect(link).toBe(path.join('inner', 'file.txt'));
    });

    it('should reject an absolute symlink target pointing outside the package', () => {
      const src = '/package';
      const filesystem = new Filesystem(src);
      // Absolute target outside the package. With path.join this previously
      // bypassed the out-of-package guard; with path.resolve it correctly
      // resolves to a "../"-prefixed path and is rejected.
      expect(() => {
        filesystem.insertLink(
          path.join(src, 'link'),
          false,
          path.join(src, 'subdir'), // parentPath
          '/etc/passwd', // absolute target outside the package
          src,
        );
      }).toThrow('links out of the package');
    });
  });
});
