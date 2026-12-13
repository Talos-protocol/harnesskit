import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { GuideDoc, guideDescription } from "@/components/docs/guide-page";
import { GUIDE, guidePage } from "@/lib/guide";
import { pageMetadata } from "@/lib/metadata";

export function generateStaticParams() {
  return GUIDE.filter((p) => p.slug !== "").map((p) => ({ slug: p.slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const page = guidePage((await params).slug);
  if (!page) return {};
  return pageMetadata({ path: `/docs/${page.slug}`, title: page.title, description: guideDescription(page) });
}

export default async function GuideRoute({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const page = slug ? guidePage(slug) : undefined;
  if (!page) notFound();
  return <GuideDoc page={page} />;
}
