import type { Metadata } from "next";
import { Benchmarks } from "@/components/sections/benchmarks";
import { DeveloperExperience } from "@/components/sections/developer-experience";
import { FinalCta } from "@/components/sections/final-cta";
import { Harnesses } from "@/components/sections/harnesses";
import { Hero } from "@/components/sections/hero";
import { OpenSource } from "@/components/sections/open-source";
import { Primitives } from "@/components/sections/primitives";
import { Principles } from "@/components/sections/principles";
import { SiteShell } from "@/components/site/site-shell";
import { site } from "@/lib/site";

const TITLE = "HarnessKit — The building blocks of reliable agents";

export const metadata: Metadata = {
  title: { absolute: TITLE },
  description: site.description,
  alternates: { canonical: "/" },
  openGraph: { title: TITLE, description: site.description, url: "/", siteName: site.name, type: "website" },
};

export default function Home() {
  return (
    <SiteShell>
      <main id="main" className="frame md:border-x md:border-border">
        <Hero />
        <Principles />
        <Primitives />
        <Harnesses />
        <DeveloperExperience />
        <Benchmarks />
        <OpenSource />
        <FinalCta />
      </main>
    </SiteShell>
  );
}
