import {
  BorderStyle,
  Document,
  HeightRule,
  ImageRun,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from "docx";
import { resolveBrand } from "../brand/kit";
import { isDarkHex } from "../highlight";
import { mermaidFallbackText, mermaidRasterOrNull } from "../mermaid/export";
import type { Block, Deck, ResolvedTheme, Slide } from "../model/schema";
import { resolveTheme, titleSize } from "../model/schema";
import type { DeckSession } from "../model/session";
import { blockToText, widgetToText } from "../model/text";
import { fitBox, loadBrandMark, loadRaster } from "./images";

const PAGE_WIDTH = 12240;
const PAGE_HEIGHT = 15840;

export async function buildDocx(deck: Deck, session: DeckSession): Promise<Blob> {
  return buildDocument(deck, session, false);
}

export async function buildHandout(deck: Deck, session: DeckSession): Promise<Blob> {
  return buildDocument(deck, session, true);
}

async function buildDocument(deck: Deck, session: DeckSession, handout: boolean): Promise<Blob> {
  const theme = resolveTheme(deck.theme);
  const sections = [];
  for (const slide of deck.slides.filter((item) => !item.hidden)) {
    sections.push(await sectionForSlide(deck, slide, session, handout));
  }

  const document = new Document({
    title: deck.title,
    creator: deck.author,
    background: { color: plain(theme.background) },
    sections,
  });
  return Packer.toBlob(document);
}

async function sectionForSlide(deck: Deck, slide: Slide, session: DeckSession, handout: boolean) {
  const theme = resolveTheme(deck.theme, slide.theme);
  const paragraphs: Paragraph[] = [
    paragraph(slide.title, theme.fontHeading, titleSize(theme, slide.layout), theme.text, true),
  ];
  if (slide.subtitle) paragraphs.push(paragraph(slide.subtitle, theme.fontBody, 18, theme.muted, false));
  if (slide.layout === "title" && deck.author) paragraphs.push(paragraph(deck.author, theme.fontBody, 14, theme.muted, false));
  const brand = resolveBrand(deck.brand);
  if (brand) {
    const mark = await loadBrandMark(isDarkHex(theme.background) ? brand.markDark : brand.markLight);
    paragraphs.push(
      new Paragraph({
        spacing: { after: 120 },
        children: [
          ...(mark
            ? [
                new ImageRun({
                  type: mark.mime === "image/png" ? "png" : "jpg",
                  data: mark.bytes,
                  transformation: { width: theme.type.mark * (mark.width / mark.height), height: theme.type.mark },
                }),
              ]
            : []),
          run(mark ? ` ${brand.wordmark}` : brand.wordmark, theme.fontBody, theme.type.wordmark, theme.text, true),
          ...(brand.tail ? [run(` ${brand.tail}`, theme.fontBody, theme.type.wordmark, brand.highlight, true)] : []),
        ],
      }),
    );
  }

  const body: Array<Paragraph | Table> = [...paragraphs];
  body.push(...(await blockPieces(slide.blocks ?? [], theme)));
  if (slide.side?.length) {
    body.push(paragraph("Examples", theme.fontHeading, 16, theme.accent, true));
    body.push(...(await blockPieces(slide.side, theme)));
  }
  if (slide.widgets?.length) {
    body.push(paragraph("Decisions", theme.fontHeading, 16, theme.accent, true));
    for (const widget of slide.widgets) {
      body.push(
        ...lines(widgetToText(widget, session.answers[slide.id]?.[widget.id]), theme.fontBody, 14, theme.text, false),
      );
    }
  }
  if (slide.notes || handout) {
    body.push(paragraph("Script", theme.fontHeading, 14, theme.accent, true));
    body.push(...lines(slide.notes || "No script.", theme.fontBody, 13, theme.muted, false));
  }
  const taken = session.notes[slide.id];
  if (taken || handout) {
    body.push(paragraph("Taken notes", theme.fontHeading, 14, theme.accent, true));
    body.push(...lines(taken || "No notes taken.", theme.fontBody, 13, theme.text, false));
  }

  const noBorder = { style: BorderStyle.NONE, size: 0, color: "FFFFFF" };
  const table = new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [
      new TableRow({
        height: { value: 13680, rule: HeightRule.ATLEAST },
        children: [
          new TableCell({
            width: { size: 100, type: WidthType.PERCENTAGE },
            shading: { type: ShadingType.CLEAR, fill: plain(theme.background) },
            margins: { top: 120, bottom: 120, left: 160, right: 160 },
            borders: { top: noBorder, bottom: noBorder, left: noBorder, right: noBorder },
            children: body,
          }),
        ],
      }),
    ],
  });

  return {
    properties: {
      page: {
        size: { width: PAGE_WIDTH, height: PAGE_HEIGHT },
        margin: { top: 720, bottom: 720, left: 720, right: 720 },
      },
    },
    children: [table],
  };
}

async function blockPieces(blocks: Block[], theme: ResolvedTheme): Promise<Array<Paragraph | Table>> {
  const paragraphs: Array<Paragraph | Table> = [];
  for (const block of blocks) {
    if (block.type === "table") {
      paragraphs.push(dataTable(block, theme));
      continue;
    }
    if (block.type === "image") {
      let image;
      try {
        image = await loadRaster(block.src);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Slide image failed: ${message}`);
      }
      const box = fitBox(image.width, image.height, 620, 280);
      paragraphs.push(
        new Paragraph({
          children: [
            new ImageRun({
              type: image.mime === "image/png" ? "png" : "jpg",
              data: image.bytes,
              transformation: { width: Math.round(box.width), height: Math.round(box.height) },
            }),
          ],
        }),
      );
      if (block.alt) paragraphs.push(paragraph(block.alt, theme.fontBody, 12, theme.muted, false));
      continue;
    }
    if (block.type === "mermaid") {
      let image;
      try {
        image = await mermaidRasterOrNull(block, theme);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Mermaid diagram failed: ${message}`);
      }
      if (!image) {
        paragraphs.push(...lines(mermaidFallbackText(block), theme.fontMono, 12, theme.text, false));
        continue;
      }
      const box = fitBox(image.width, image.height, 620, 280);
      paragraphs.push(
        new Paragraph({
          children: [
            new ImageRun({
              type: "png",
              data: image.bytes,
              transformation: { width: Math.round(box.width), height: Math.round(box.height) },
            }),
          ],
        }),
      );
      if (block.caption) paragraphs.push(paragraph(block.caption, theme.fontBody, 12, theme.muted, false));
      continue;
    }
    if (block.type === "code") {
      paragraphs.push(...lines(block.code.replace(/\s+$/, ""), theme.fontMono, 12, theme.text, false));
      continue;
    }
    const text = blockToText(block);
    if (!text) continue;
    const font = block.type === "quote" ? theme.fontHeading : theme.fontBody;
    paragraphs.push(...lines(text, font, block.type === "quote" ? 20 : 16, theme.text, false));
  }
  return paragraphs;
}

function dataTable(block: Extract<Block, { type: "table" }>, theme: ResolvedTheme): Table {
  const border = { style: BorderStyle.SINGLE, size: 4, color: plain(theme.muted) };
  const borders = { top: border, bottom: border, left: border, right: border };
  const width = Math.floor(100 / block.headers.length);
  const cell = (text: string, header: boolean) =>
    new TableCell({
      width: { size: width, type: WidthType.PERCENTAGE },
      shading: { type: ShadingType.CLEAR, fill: plain(header ? theme.surface : theme.background) },
      margins: { top: 60, bottom: 60, left: 80, right: 80 },
      borders,
      children: [new Paragraph({ children: [run(text || " ", theme.fontBody, 12, theme.text, header)] })],
    });
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [
      new TableRow({ tableHeader: true, children: block.headers.map((header) => cell(header, true)) }),
      ...block.rows.map(
        (row) => new TableRow({ children: block.headers.map((_, index) => cell(row[index] ?? "", false)) }),
      ),
    ],
  });
}

function paragraph(text: string, font: string, points: number, color: string, bold: boolean): Paragraph {
  return new Paragraph({
    spacing: { after: 120 },
    children: [run(text, font, points, color, bold)],
  });
}

function lines(text: string, font: string, points: number, color: string, bold: boolean): Paragraph[] {
  return text.split("\n").map((line) => paragraph(line.length > 0 ? line : " ", font, points, color, bold));
}

function run(text: string, font: string, points: number, color: string, bold: boolean): TextRun {
  return new TextRun({ text, font, size: points * 2, color: plain(color), bold });
}

function plain(hex: string): string {
  return hex.slice(1).toUpperCase();
}
