import { describe, expect, it } from "vitest";
import { analyzeStaticBuildTimeExternalAssets } from "./external-asset-static-plan";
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
        path: "src/components/ui/avatars/Avatar.astro",
        content: `---\nimport { Image } from 'astro:assets';\nconst { src } = Astro.props;\n---\n<Image src={src} width={32} height={32} alt="" />`,
      },
      {
        path: "src/components/sections/testimonials/TestimonialItem.astro",
        content: `---\nimport { Image } from 'astro:assets';\nconst { avatarSrc } = Astro.props;\n---\n<Image src={avatarSrc} inferSize alt="" />`,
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
        content: `---\nimport TestimonialsSectionAlt from '../components/sections/testimonials/TestimonialsSectionAlt.astro';\nconst avatarSrcs = ['${plainOnlyUrl}'];\n---\n<TestimonialsSectionAlt t={{ avatarSrc: avatarSrcs[0] }} />`,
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
    expect(urls).toContain(megaUrl);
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
});
