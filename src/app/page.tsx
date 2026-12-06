import { Benchmarks } from "@/components/sections/benchmarks";
import { DeveloperExperience } from "@/components/sections/developer-experience";
import { FinalCta } from "@/components/sections/final-cta";
import { Footer } from "@/components/sections/footer";
import { Harnesses } from "@/components/sections/harnesses";
import { Hero } from "@/components/sections/hero";
import { Nav } from "@/components/sections/nav";
import { OpenSource } from "@/components/sections/open-source";
import { Primitives } from "@/components/sections/primitives";
import { Principles } from "@/components/sections/principles";

export default function Home() {
  return (
    <div id="top">
      <Nav />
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
      <Footer />
    </div>
  );
}
