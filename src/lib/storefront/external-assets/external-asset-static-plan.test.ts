import { describe, expect, it } from "vitest";
import {
  analyzeStaticBuildTimeExternalAssets,
  hasStaticBuildTimeExternalAssetDemand,
} from "./external-asset-static-plan";
import type { ThemeExternalAssetManifestEntry } from "./external-asset-types";

describe("analyzeStaticBuildTimeExternalAssets", () => {
  it("bails out immediately with status=none for plain <img> and CSS background-image sites", () => {
    const plan = analyzeStaticBuildTimeExternalAssets([
      {
        path: "astro.config.mjs",
        content: `import { defineConfig } from 'astro/config';\nexport default defineConfig({ output: 'static' });\n`,
      },
      {
        path: "src/pages/index.astro",
        content: `<img src="https://images.unsplash.com/photo-123?w=400" alt="plain" />\n<div style="background-image:url(https://cdn.example.com/bg.jpg)"></div>\n`,
      },
    ]);
    expect(plan.hasDemand).toBe(false);
    expect(plan.status).toBe("none");
    expect(plan.candidates).toEqual([]);
    expect(plan.origins).toEqual([]);
    expect(plan.estimatedAddedBytes).toBe(0);
  });

  it("selects only astro:assets <Image>/inferSize branches and excludes plain <img> sibling views", () => {
    const imgUrl = "https://images.unsplash.com/photo-1568602471122-7832951cc4c5?w=300&h=300&q=80";
    const inferUrl = "https://images.unsplash.com/photo-1593104547489-5cfb3839a3b5?w=320&h=320&q=80";
    const megaUrl = "https://images.unsplash.com/photo-1544005313-94ddf0286df2?w=320&h=320&q=80";
    const plainOnlyUrl = "https://images.unsplash.com/photo-1500648767791-00dcc994a43e?w=320&h=320&q=80";

    const plan = analyzeStaticBuildTimeExternalAssets([
      {
        path: "astro.config.mjs",
        content: `export default { image: { domains: ['images.unsplash.com'] } };`,
      },
      {
        path: "tsconfig.json",
        content: JSON.stringify({
          compilerOptions: { baseUrl: ".", paths: { "@data/*": ["src/data_files/*"] } },
        }),
      },
      {
        path: "src/pages/index.astro",
        content: `---\nimport HomeView from '../views/HomeView.astro';\nimport ProductsIndexView from '../views/ProductsIndexView.astro';\n---\n<HomeView /><ProductsIndexView />`,
      },
      {
        path: "src/components/ui/avatars/Avatar.astro",
        content: `---\nimport { Image } from 'astro:assets';\nconst { src } = Astro.props;\n---\n<Image src={src} width={32} height={32} alt="" />`,
      },
      {
        path: "src/components/sections/testimonials/TestimonialItem.astro",
        content: `---\nimport { Image } from 'astro:assets';\nconst { avatarSrc } = Astro.props;\n---\n<Image src={avatarSrc} inferSize alt="" />`,
      },
      {
        path: "src/components/ui/cards/CardProduct.astro",
        content: `---\nimport { Image } from 'astro:assets';\nimport type { CollectionEntry } from 'astro:content';\ninterface Props { product: CollectionEntry<'products'> }\nconst { product } = Astro.props;\n---\n<Image src={product.data.main.imgCard} alt="" />`,
      },
      {
        path: "src/components/sections/features/FeaturesStatsAlt.astro",
        content: `---\nimport { Image } from 'astro:assets';\nimport heroLocal from './features-image.avif';\n---\n<Image src={heroLocal} alt="" />`,
      },
      {
        path: "src/components/ui/avatars/AvatarTestimonialSection.astro",
        content: `---\nconst { src } = Astro.props;\n---\n<img src={src} alt="" />`,
      },
      {
        path: "src/components/sections/testimonials/TestimonialsSectionAlt.astro",
        content: `---\nimport AvatarTestimonialSection from '../../ui/avatars/AvatarTestimonialSection.astro';\nconst { t } = Astro.props;\n---\n<AvatarTestimonialSection src={t.avatarSrc} />`,
      },
      {
        path: "src/views/HomeView.astro",
        content: `---\nimport Avatar from '../components/ui/avatars/Avatar.astro';\nimport TestimonialItem from '../components/sections/testimonials/TestimonialItem.astro';\nconst avatars = ['${imgUrl}'];\nconst t = '${inferUrl}';\n---\n<Avatar src={avatars[0]} /><TestimonialItem avatarSrc={t} />`,
      },
      {
        path: "src/views/ProductsIndexView.astro",
        content: `---\nimport CardProduct from '../components/ui/cards/CardProduct.astro';\nimport FeaturesStatsAlt from '../components/sections/features/FeaturesStatsAlt.astro';\nimport TestimonialsSectionAlt from '../components/sections/testimonials/TestimonialsSectionAlt.astro';\nconst avatarSrcs = ['${plainOnlyUrl}'];\n---\n<CardProduct product={p} /><FeaturesStatsAlt /><TestimonialsSectionAlt t={{ avatarSrc: avatarSrcs[0] }} />`,
      },
      {
        path: "src/data_files/mega_link.ts",
        content: `export const mega = { image: '${megaUrl}' };`,
      },
      {
        path: "src/components/ui/links/MegaMenuLink.astro",
        content: `---\nimport { Image } from 'astro:assets';\nimport { mega } from '@data/mega_link';\n---\n<Image src={mega.image} inferSize alt="" />`,
      },
    ]);

    const urls = plan.candidates.map((c) => c.url);
    expect(urls).toContain(imgUrl);
    expect(urls).toContain(inferUrl);
    // Unreachable from src/pages/**
    expect(urls).not.toContain(megaUrl);
    // ProductsIndexView only uses CardProduct (CollectionEntry) + plain <img>
    expect(urls).not.toContain(plainOnlyUrl);
    expect(plan.status).toBe("needs_confirmation");
    expect(plan.origins.map((o) => o.origin)).toEqual(["https://images.unsplash.com"]);
  });

  it("detects Google Fonts provider and companion fonts.gstatic.com origin", () => {
    const plan = analyzeStaticBuildTimeExternalAssets([
      {
        path: "astro.config.ts",
        content: `import { defineConfig, fontProviders } from "astro/config";
export default defineConfig({
  fonts: [{ provider: fontProviders.google(), name: "Google Sans Code", cssVariable: "--font-mono" }],
});`,
      },
    ]);

    expect(plan.hasDemand).toBe(true);
    expect(plan.status).toBe("needs_confirmation");
    expect(plan.requiredOrigins).toContain("https://fonts.google.com");
    expect(plan.requiredOrigins).toContain("https://fonts.googleapis.com");
    expect(plan.requiredOrigins).toContain("https://fonts.gstatic.com");
    const gstatic = plan.origins.find((o) => o.hostname === "fonts.gstatic.com");
    expect(gstatic?.companion).toBe(true);
  });

  it("refuses and redacts HTTP, localhost, and secret-query URLs", () => {
    const plan = analyzeStaticBuildTimeExternalAssets([
      {
        path: "astro.config.mjs",
        content: `export default { image: { remotePatterns: [{ protocol: 'https', hostname: '**' }] } };`,
      },
      {
        path: "src/pages/index.astro",
        content: `---\nimport { Image } from 'astro:assets';\nconst a = "https://cdn.example.com/p.png?api_key=supersecret";\nconst b = "https://localhost/internal.png";\nconst c = "https://127.0.0.1/meta.png";\nconst ok = "https://cdn.example.com/hero.png";\n---\n<Image src={ok} inferSize alt="" />`,
      },
    ]);

    expect(plan.candidates.map((c) => c.url)).toEqual(["https://cdn.example.com/hero.png"]);
    expect(plan.warnings.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(plan.warnings)).not.toContain("supersecret");
    expect(JSON.stringify(plan.warnings)).toMatch(/REDACTED/);
  });

  it("reports status=cached with 0 estimated added bytes when all entries are already cached", () => {
    const url = "https://images.unsplash.com/photo-1568602471122-7832951cc4c5?w=300";
    const cached: ThemeExternalAssetManifestEntry[] = [
      {
        requestUrl: url,
        finalUrl: url,
        kind: "image",
        digest: "a".repeat(64),
        sizeBytes: 12345,
        mimeType: "image/jpeg",
        acquiredAt: "2026-12-29T00:00:00.000Z",
        origin: "https://images.unsplash.com",
      },
    ];
    const plan = analyzeStaticBuildTimeExternalAssets(
      [
        { path: "astro.config.mjs", content: `export default { image: { domains: ['images.unsplash.com'] } };` },
        { path: "src/pages/index.astro", content: `---\nimport { Image } from 'astro:assets';\nconst u = '${url}';\n---\n<Image src={u} inferSize alt="" />` },
      ],
      { cachedEntries: cached },
    );

    expect(plan.status).toBe("cached");
    expect(plan.newCount).toBe(0);
    expect(plan.cachedCount).toBe(1);
    expect(plan.totalCachedBytes).toBe(12345);
    expect(plan.estimatedAddedBytes).toBe(0);
  });

  it("preserves @/* tsconfig globs, parses vite resolve aliases, and detects fontProviders.fontsource()", () => {
    const plan = analyzeStaticBuildTimeExternalAssets([
      {
        path: "astro.config.ts",
        content: `import path from 'path';
import { defineConfig, fontProviders } from 'astro/config';
export default defineConfig({
  fonts: [{ provider: fontProviders.fontsource(), name: 'Inter' }],
  image: { domains: ['cdn.pixabay.com'] },
  vite: { resolve: { alias: { '~': path.resolve(__dirname, './src') } } },
});`,
      },
      {
        path: "tsconfig.json",
        content: `{
  // comment
  "compilerOptions": {
    "paths": { "@/*": ["./src/*"], "@data/*": ["./src/data/*"] }
  }
}`,
      },
      {
        path: "src/components/common/Image.astro",
        content: `---\nimport { Image as AstroImage } from 'astro:assets';\nconst { src } = Astro.props;\n---\n<AstroImage src={src} width={100} height={100} alt="" />`,
      },
      {
        path: "src/components/widgets/Hero.astro",
        content: `---\nimport Image from '~/components/common/Image.astro';\nconst { image } = Astro.props;\n---\n<Image src={image.src} />`,
      },
      {
        path: "src/pages/mobile.astro",
        content: `---\nimport Hero from '~/components/widgets/Hero.astro';\n---\n<Hero image={{ src: 'https://cdn.pixabay.com/photo/2017/02/03/01/56/smartphone-2034330_1280.png' }} />`,
      },
    ]);

    expect(plan.requiredOrigins).toContain("https://api.fontsource.org");
    expect(plan.requiredOrigins).toContain("https://cdn.jsdelivr.net");
    expect(plan.requiredOrigins).toContain("https://cdn.pixabay.com");
    expect(plan.candidates.map((c) => c.url)).toContain(
      "https://cdn.pixabay.com/photo/2017/02/03/01/56/smartphone-2034330_1280.png",
    );
  });

  it("prunes unpic-delegated CDN URLs on page wrappers while retaining non-unpic hosts and getImage() post covers", () => {
    const unsplashPage = "https://images.unsplash.com/photo-1521517407911-565264e7d82d?w=800";
    const unsplashOg = "https://images.unsplash.com/photo-1519389950473-47ba0277781c?w=1200";
    const pixabay = "https://cdn.pixabay.com/photo/2017/02/03/01/56/smartphone-2034330_1280.png";
    const plan = analyzeStaticBuildTimeExternalAssets([
      {
        path: "astro.config.ts",
        content: `export default { image: { domains: ['cdn.pixabay.com', 'images.unsplash.com'] } };`,
      },
      {
        path: "src/components/common/Image.astro",
        content: `---\nimport { Image as AstroImage } from 'astro:assets';\nimport { transformUrl, parseUrl } from 'unpic';\nimport { findImage } from '../utils/images';\nconst { src } = Astro.props;\nconst resolved = await findImage(src);\nconst isCdn = typeof resolved === 'string' && parseUrl(resolved);\n---\n{isCdn ? <img src={transformUrl({ url: resolved })} /> : <AstroImage src={resolved} alt="" />}`,
      },
      {
        path: "src/utils/images.ts",
        content: `import { getImage } from 'astro:assets';\nexport const findImage = async (u: string) => u;\nexport async function adapt(url: string) { return getImage({ src: url, width: 1200, height: 626 }); }`,
      },
      {
        path: "src/components/common/Metadata.astro",
        content: `---\nimport { adapt } from '../utils/images';\nconst og = await adapt('');\n---\n<meta property="og:image" content={String(og)} />`,
      },
      {
        path: "src/pages/index.astro",
        content: `---\nimport Image from '../components/common/Image.astro';\n---\n<Image src="${unsplashPage}" /><Image src="${pixabay}" />`,
      },
      {
        path: "src/data/post/hello.md",
        content: `---\ntitle: Hello\nimage: ${unsplashOg}\n---\nBody`,
      },
    ]);
    const urls = plan.candidates.map((c) => c.url);
    expect(urls).toContain(pixabay);
    expect(urls).toContain(unsplashOg);
    expect(urls).not.toContain(unsplashPage);
  });

  it("keeps the exact Start stylesheet browser variant", () => {
    const url = "https://fonts.googleapis.com/css2?family=Example";
    const ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_6_8) Safari/533.21.1";
    const plan = analyzeStaticBuildTimeExternalAssets([
      { path: "package.json", content: JSON.stringify({
        dependencies: { "@tanstack/react-start": "1.160.0" },
        scripts: { fonts: "tsx scripts/load.ts", build: "npm run fonts && vite build" },
      }) },
      { path: "scripts/load.ts", content: `fetch('${url}', { headers: { 'User-Agent': '${ua}', }, })` },
    ]);
    expect(plan.candidates[0]?.varyUserAgent).toBe(ua);
  });

  it("matches Codex Start font prebuild script convention (start-asset-script parity)", () => {
    const cssUrl = "https://fonts.googleapis.com/css2?family=Newsreader:wght@400;600&display=swap";
    const plan = analyzeStaticBuildTimeExternalAssets([
      {
        path: "package.json",
        content: JSON.stringify({
          dependencies: { "@tanstack/react-start": "1.160.0" },
          scripts: {
            "prebuild:fonts": "tsx scripts/fetch-fonts.ts",
            build: "pnpm run prebuild:fonts && vite build",
          },
        }),
      },
      {
        path: "scripts/fetch-fonts.ts",
        content: `export async function run() { return fetch('${cssUrl}'); }`,
      },
    ]);
    expect(plan.hasDemand).toBe(true);
    expect(plan.candidates.map((c) => c.url)).toEqual([cssUrl]);
    expect(plan.requiredOrigins).toEqual([
      "https://fonts.googleapis.com",
      "https://fonts.gstatic.com",
    ]);
  });

  it("exposes fast-path hasStaticBuildTimeExternalAssetDemand matching full planner SSOT", () => {
    // Plain <img> Astro site -> false
    expect(
      hasStaticBuildTimeExternalAssetDemand([
        { path: "astro.config.mjs", content: "export default {};" },
        { path: "src/pages/index.astro", content: `<img src="https://cdn.example.com/a.jpg" />` },
      ]),
    ).toBe(false);
    // Non-Astro site containing `inferSize` text in app code -> false
    expect(
      hasStaticBuildTimeExternalAssetDemand([
        { path: "package.json", content: JSON.stringify({ dependencies: { "@tanstack/react-start": "1.0.0" } }) },
        { path: "src/routes/index.tsx", content: `export const inferSize = true;` },
      ]),
    ).toBe(false);
    // Astro site with remote image domains -> true
    expect(
      hasStaticBuildTimeExternalAssetDemand([
        { path: "astro.config.mjs", content: `export default { image: { domains: ['images.unsplash.com'] } };` },
      ]),
    ).toBe(true);
    // Astro site with fontProviders -> true
    expect(
      hasStaticBuildTimeExternalAssetDemand([
        { path: "astro.config.ts", content: `export default { fonts: [{ provider: fontProviders.google() }] };` },
      ]),
    ).toBe(true);
    // Start font prebuild script -> true
    expect(
      hasStaticBuildTimeExternalAssetDemand([
        {
          path: "package.json",
          content: JSON.stringify({
            dependencies: { "@tanstack/react-start": "1.160.0" },
            scripts: { fonts: "tsx scripts/fonts.ts", build: "pnpm run fonts && vite build" },
          }),
        },
        {
          path: "scripts/fonts.ts",
          content: `fetch('https://fonts.googleapis.com/css2?family=Inter')`,
        },
      ]),
    ).toBe(true);
  });

  it("builds unifont-exact Google Fonts CSS2 URLs with weights and italic styles", () => {
    const plan = analyzeStaticBuildTimeExternalAssets([
      {
        path: "astro.config.ts",
        content: `import { defineConfig, fontProviders } from "astro/config";
export default defineConfig({
  fonts: [{
    provider: fontProviders.google(),
    name: "Google Sans Code",
    weights: [300, 400, 500, 600, 700],
    styles: ["normal", "italic"],
    cssVariable: "--font-google-sans-code",
  }],
});`,
      },
    ]);
    expect(plan.candidates.map((c) => c.url)).toContain(
      "https://fonts.googleapis.com/css2?family=Google%20Sans%20Code:ital,wght@0,300;0,400;0,500;0,600;0,700;1,300;1,400;1,500;1,600;1,700",
    );
  });

  it("emits exact Fontsource metadata URLs, skips findImage-only unpic callers, and categorizes optional embeds", () => {
    const unsplashHero = "https://images.unsplash.com/photo-1519389950473-47ba0277781c?w=1200";
    const plan = analyzeStaticBuildTimeExternalAssets([
      {
        path: "astro.config.ts",
        content: `import { defineConfig, fontProviders } from 'astro/config';
export default defineConfig({
  image: { domains: ['images.unsplash.com', 'cdn.pixabay.com'] },
  fonts: [{
    provider: fontProviders.fontsource(),
    name: 'Inter',
    weights: ['100 900'],
    styles: ['normal'],
    subsets: ['latin'],
  }],
});`,
      },
      {
        path: "src/utils/images.ts",
        content: `import { getImage } from 'astro:assets';
export const findImage = async (p: string) => p;
export const adaptOpenGraphImages = async (url: string) => {
  return getImage({ src: url, width: 1200, height: 626 });
};`,
      },
      {
        path: "src/components/common/Image.astro",
        content: `---\nimport { Image as AstroImage } from 'astro:assets';\nimport { parseUrl } from 'unpic';\nimport { findImage } from '../../utils/images';\nconst { src } = Astro.props;\nconst r = await findImage(src);\n---\n{parseUrl(r) ? <img src={r} /> : <AstroImage src={r} alt="" />}`,
      },
      {
        path: "src/components/blog/GridItem.astro",
        content: `---\nimport Image from '../common/Image.astro';\nimport { findImage } from '../../utils/images';\nconst { src } = Astro.props;\nconst r = await findImage(src);\n---\n<Image src={r} />`,
      },
      {
        path: "src/pages/index.astro",
        content: `---\nimport GridItem from '../components/blog/GridItem.astro';\n---\n<GridItem src="${unsplashHero}" />`,
      },
      {
        path: "src/data/post/embed.mdx",
        content: `---\ntitle: Demo\n---\nhttps://publish.twitter.com/oembed?url=https://twitter.com/a/status/1\nhttps://vimeo.com/api/v2/video/178430038.json\n`,
      },
    ]);
    const urls = plan.candidates.map((c) => c.url);
    expect(urls).toContain("https://api.fontsource.org/v1/fonts");
    expect(urls).toContain("https://api.fontsource.org/v1/fonts/inter");
    expect(urls).toContain("https://api.fontsource.org/v1/variable/inter");
    expect(urls).not.toContain(unsplashHero);
  });
});
