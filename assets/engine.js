export async function createEngine() {
  const { FFmpeg } = await import('./vendor/ffmpeg/index.js');
  const ffmpeg = new FFmpeg();
  const relative = path => new URL(`./vendor/core/${path}`, import.meta.url).href;
  try {
    await ffmpeg.load({ coreURL: relative('ffmpeg-core.js'), wasmURL: relative('ffmpeg-core.wasm') });
  } catch (error) {
    ffmpeg.terminate();
    throw error;
  }
  return {
    write: (path, data) => ffmpeg.writeFile(path, data),
    read: path => ffmpeg.readFile(path),
    remove: path => ffmpeg.deleteFile(path),
    async exec(args) {
      const logs = [];
      const listener = ({ message }) => logs.push(message);
      ffmpeg.on('log', listener);
      try {
        const exit = await ffmpeg.exec(args, 300_000);
        if (exit !== 0) throw new Error(logs.slice(-5).join('\n') || `FFmpeg завершился с кодом ${exit}.`);
        return logs.join('\n');
      } finally {
        ffmpeg.off('log', listener);
      }
    },
  };
}
