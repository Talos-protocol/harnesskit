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

const TITLE = "HarnessKit — Build tested agent harnesses";
const DESCRIPTION = "Build tested agent harnesses for your workflows. HarnessKit uses past runs to choose a model for each task and calls in a stronger one when needed.";

export const metadata: Metadata = {
  title: { absolute: TITLE },
  description: DESCRIPTION,
  alternates: { canonical: "/" },
  openGraph: { title: TITLE, description: DESCRIPTION, url: "/", siteName: site.name, type: "website" },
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
