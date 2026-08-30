import { supabase } from "@/lib/supabase";
import {
  SFHC_ARTICLE_11_CODES,
  isValidArticle11Code,
} from "@/utils/sfhcArticle11";
import {
  getStandardsForViolationCode,
  buildStandardsPromptBlock,
} from "@/utils/directorsRulesStandards";
import type { ComplianceResult } from "@/types/compliance";
import {
  aiViolationListSchema,
  complianceResultSchema,
} from "@/schemas/aiSchema";

interface AnthropicTextBlock {
  type: string;
  text: string;
}

/**
 * Calls Claude through the `ai-proxy` Edge Function.
 *
 * The provider key lives on the server. It must never be read here: Vite inlines
 * `import.meta.env.VITE_*` at build time, so any key referenced in this file would
 * be shipped to the browser in the bundle.
 *
 * The model is pinned server-side, so callers only supply the prompt and budget.
 */
async function callClaude(params: {
  operation: "extractViolations" | "analyzePacketCompliance" | "generateCorrectedPacket";
  system: string;
  messages: { role: "user" | "assistant"; content: string }[];
  max_tokens: number;
}): Promise<{ content: AnthropicTextBlock[] }> {
  const { data, error } = await supabase.functions.invoke("ai-proxy", {
    body: { ...params, operation: params.max_tokens === 1000 ? "extractViolations" : params.max_tokens === 2000 ? "analyzePacketCompliance" : "generateCorrectedPacket" },
  });
  if (error) throw error;
  return data as { content: AnthropicTextBlock[] };
}

export const aiService = {
  async extractViolations(reportText: string) {
    const systemPrompt = `
You are an expert San Francisco Department of Public Health inspector.
Your task is to analyze inspection report text and extract structured violation data.

RULES:
1. ONLY use San Francisco Health Code Article 11 citation codes.
2. For each violation, identify the code (e.g., § 581(b)(13)), the observation, and a suggested corrective action.
3. Use pre-authorized regulatory language for corrective actions where applicable.

ALLOWED CODES:
${SFHC_ARTICLE_11_CODES.map((c) => `- ${c.code}: ${c.label}`).join("\n")}

RESPONSE FORMAT:
Return a JSON array of objects:
[{ "code": "§ 581(b)(13)", "observation": "...", "correctiveAction": "..." }]
`;

    const response = await callClaude({
      max_tokens: 1000,
      system: systemPrompt,
      messages: [{ role: "user", content: reportText }],
    });

    const content = response.content[0];
    if (content.type === "text") {
      try {
        // Find JSON in the response
        const jsonMatch = content.text.match(/\[.*\]/s);
        if (jsonMatch) {
          const rawViolations = JSON.parse(jsonMatch[0]);

          // Validate with Zod at the boundary
          const parsedViolations = aiViolationListSchema.parse(rawViolations);

          // Filter for valid Article 11 codes only
          const validViolations = parsedViolations.filter((v) =>
            isValidArticle11Code(v.code),
          );

          // Post-process to add standards
          return validViolations.map((v) => {
            const standards = getStandardsForViolationCode(v.code);
            const standardsPrompt = buildStandardsPromptBlock(standards);
            return {
              ...v,
              regulatoryStandards: standardsPrompt,
            };
          });
        }
      } catch (e) {
        console.error("Failed to parse or validate AI response", e);
      }
    }

    return [];
  },

  async analyzePacketCompliance(
    text: string,
    fileName: string,
  ): Promise<ComplianceResult> {
    const systemPrompt = `
You are an expert at analyzing Director Hearing Packets for compliance with SF Health Department Standard Operating Procedures.

Your task is to analyze draft hearing packet documents and identify compliance issues against the SOP requirements.

DIRECTOR HEARING PACKET SOP RULES (SFDPH):
1. SOP-001: Cover Page must include case number format (#HHP-YY-XX) and address.
2. SOP-002: Enforcement Synopsis must include responsible parties, purpose of hearing, and enforcement codes.
3. SOP-004: Chronology must include hearing date and align exactly with exhibit timelines.
4. SOP-005: Exhibit Labels must be in RED, top-right corner, lettered A, B, C...
5. SOP-009: Photos must be ONE PER PAGE with date, time, label, address, and description.
6. SOP-010: Notice of Hearing must be served AT LEAST 14 CALENDAR DAYS prior to hearing.
7. SOP-012: Final Package must be delivered AT LEAST 5 CALENDAR DAYS prior to hearing.

RULES FOR COMPLIANCE CHECKING:
1. Check for all required sections in the correct sequence
2. Verify each section contains necessary elements
3. Identify missing or incorrect content
4. Flag formatting issues that would affect legal validity

RESPONSE FORMAT:
Return a JSON object with this structure:
{
  "isCompliant": boolean,
  "score": number (0-100),
  "issues": [
    {
      "id": "string",
      "category": "missing_section" | "incorrect_sequence" | "formatting" | "content" | "missing_element",
      "severity": "critical" | "major" | "minor" | "info",
      "description": "string",
      "location": "string (optional - where in document)",
      "suggestion": "string",
      "reference": "string (optional - SOP reference)"
    }
  ],
  "summary": "string",
  "missingSections": ["string array of missing section names"],
  "recommendations": ["string array of suggested fixes"]
}

Be thorough - check every required section and element.
`;

    try {
      const response = await callClaude({
        max_tokens: 2000,
        system: systemPrompt,
        messages: [
          {
            role: "user",
            content: `Analyze this draft hearing packet for SOP compliance.\n\nFile: ${fileName}\n\nDocument content:\n${text}`,
          },
        ],
      });

      const content = response.content[0];
      if (content.type === "text") {
        const jsonMatch = content.text.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const rawResult = JSON.parse(jsonMatch[0]);
          // Validate with Zod at the boundary
          return complianceResultSchema.parse(rawResult) as ComplianceResult;
        }
      }
    } catch (error) {
      console.error("Error analyzing packet compliance:", error);
    }

    return {
      isCompliant: false,
      score: 0,
      issues: [],
      summary: "Failed to analyze document",
      missingSections: [],
      recommendations: ["Please try again or manually verify compliance"],
    };
  },

  async generateCorrectedPacket(
    text: string,
    complianceResult: ComplianceResult,
  ): Promise<string> {
    const systemPrompt = `
You are an expert at editing Director Hearing Packets to ensure they comply with SF Health Department Standard Operating Procedures.

You will be provided with the original text of a draft hearing packet and a list of compliance issues and recommendations identified by an auditor.
Your job is to rewrite the hearing packet text, incorporating the recommended changes, fixing formatting, and adding any missing elements or sections as instructed.

Return the fully corrected hearing packet text in clean markdown. 
Do not include conversational preamble. Just the raw, corrected document text.
`;

    try {
      const response = await callClaude({
        max_tokens: 4000,
        system: systemPrompt,
        messages: [
          {
            role: "user",
            content: `Original Document Text:\n\n${text}\n\nCompliance Report:\n\n${JSON.stringify(complianceResult, null, 2)}\n\nPlease provide the corrected document text.`,
          },
        ],
      });

      const content = response.content[0];
      if (content.type === "text") {
        return content.text;
      }
    } catch (error) {
      console.error("Error generating corrected packet:", error);
    }

    throw new Error("Failed to generate corrected packet.");
  },
};
