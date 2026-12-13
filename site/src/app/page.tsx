import type { Metadata } from "next";
import { Agents } from "@/components/sections/agents";
import { FinalCta } from "@/components/sections/final-cta";
import { Hero } from "@/components/sections/hero";
import { HowItWorks } from "@/components/sections/how-it-works";
import { Kits } from "@/components/sections/kits";
import { OpenSource } from "@/components/sections/open-source";
import { Principles } from "@/components/sections/principles";
import { Results } from "@/components/sections/results";
import { SiteShell } from "@/components/site/site-shell";
import { site } from "@/lib/site";

const TITLE = "HarnessKit — Opus-level results from a suite of cheaper models";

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
        <HowItWorks />
        <Kits />
        <Agents />
        <Results />
        <OpenSource />
        <FinalCta />
      </main>
    </SiteShell>
  );
}
