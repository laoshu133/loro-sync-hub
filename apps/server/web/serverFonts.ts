import { create } from 'zustand';

// Register fonts from the server when the workspace loads.
interface ServerFont {
  file: string;
  family: string;
  weight: string;
  style: string;
}

interface ServerFontsStore {
  families: string[];
}

export const useServerFonts = create<ServerFontsStore>(() => ({ families: [] }));

let registeredFonts: FontFace[] = [];

const FORMATS: Record<string, string> = { woff2: 'woff2', woff: 'woff', ttf: 'truetype', otf: 'opentype' };

const fontFace = (f: ServerFont) => {
  const ext = f.file.split('.').pop()?.toLowerCase() ?? '';
  const format = FORMATS[ext];
  if (!format) return null;
  const url = `/api/fonts/file/${encodeURIComponent(f.file)}`;
  return new FontFace(f.family, `url("${url}") format("${format}")`, {
    weight: f.weight,
    style: f.style,
    display: 'swap',
  });
};

// Sin sesión o con un servidor antiguo simplemente no hay fuentes propias
export const loadServerFonts = async () => {
  let fonts: ServerFont[];
  try {
    const res = await fetch('/api/fonts');
    if (!res.ok) return;
    fonts = await res.json();
  } catch {
    return;
  }
  const nextFonts = fonts.map(fontFace).filter((font) => font !== null);
  for (const font of registeredFonts) document.fonts.delete(font);
  for (const font of nextFonts) document.fonts.add(font);
  registeredFonts = nextFonts;
  useServerFonts.setState({ families: [...new Set(nextFonts.map((font) => font.family))] });
};
