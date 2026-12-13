import { GuideDoc, guideDescription } from "@/components/docs/guide-page";
import { guidePage } from "@/lib/guide";
import { pageMetadata } from "@/lib/metadata";

const page = guidePage("")!;

export const metadata = pageMetadata({ path: "/docs", title: "Documentation", description: guideDescription(page) });

export default function DocsHome() {
  return <GuideDoc page={page} />;
}
