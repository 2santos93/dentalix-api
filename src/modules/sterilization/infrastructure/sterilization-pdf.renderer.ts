import { Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import type {
  SterilizationPdfModel,
  SterilizationPdfRow,
} from '../application/sterilization-export';

export const STERILIZATION_PDF_RENDERER = Symbol('STERILIZATION_PDF_RENDERER');

/** Pinta el modelo ya formateado; no decide nada (fechas y textos vienen hechos). */
export interface SterilizationPdfRenderer {
  render(model: SterilizationPdfModel): Promise<Buffer>;
}

const MARGIN = 36;
const FOOTER_SPACE = 28;
const CELL_PADDING = 3;
const MUTED = '#555555';
const WARNING = '#9A3412';
const RULE = '#BBBBBB';
const HEADER_FILL = '#EEEEEE';

/** Columnas en A4 apaisado (770 pt útiles con márgenes de 36). */
const COLUMNS: {
  key: keyof SterilizationPdfRow;
  label: string;
  width: number;
}[] = [
  { key: 'load', label: 'Carga', width: 70 },
  { key: 'started', label: 'Ciclo', width: 62 },
  { key: 'program', label: 'Programa y parámetros', width: 112 },
  { key: 'chemical', label: 'Químico', width: 44 },
  { key: 'biological', label: 'Biológico', width: 70 },
  { key: 'implants', label: 'Impl.', width: 30 },
  { key: 'packages', label: 'Paq.', width: 28 },
  { key: 'contents', label: 'Contenido', width: 136 },
  { key: 'expires', label: 'Vence', width: 52 },
  { key: 'status', label: 'Estado', width: 86 },
  { key: 'responsible', label: 'Responsable', width: 80 },
];

/**
 * Libro de esterilización en PDF (DX-192) con pdfkit, como la agenda de
 * contingencia (DX-339): fuentes estándar (Helvetica, WinAnsi; el modelo ya
 * dejó cada texto pintable), A4 apaisado, cabecera de columnas repetida en
 * cada página y pie con «Página X de Y». Determinista: las fechas de los
 * metadatos son las de la generación del modelo.
 */
@Injectable()
export class PdfkitSterilizationRenderer implements SterilizationPdfRenderer {
  constructor(private readonly options: { compress?: boolean } = {}) {}

  render(model: SterilizationPdfModel): Promise<Buffer> {
    const doc = new PDFDocument({
      size: 'A4',
      layout: 'landscape',
      margin: MARGIN,
      bufferPages: true,
      compress: this.options.compress ?? true,
      lang: 'es',
      displayTitle: true,
      info: {
        Title: `${model.title} · ${model.locationName}`,
        Author: model.clinicName,
        Subject: model.periodLabel,
        Creator: 'Dentalix',
        Producer: 'Dentalix',
        CreationDate: model.generatedAt,
        ModDate: model.generatedAt,
      },
    });
    const chunks: Buffer[] = [];
    const done = new Promise<Buffer>((resolve, reject) => {
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
    });

    this.header(doc, model);
    if (model.rows.length === 0) {
      doc
        .font('Helvetica')
        .fontSize(10)
        .fillColor(MUTED)
        .text('Sin cargas en el período.', MARGIN, doc.y);
      doc.fillColor('black').moveDown();
    } else {
      this.columnHeader(doc);
      for (const row of model.rows) {
        const height = this.rowHeight(doc, row);
        if (doc.y + height > this.bottom(doc)) {
          doc.addPage();
          this.columnHeader(doc);
        }
        this.row(doc, row, height);
      }
    }
    doc.moveDown();
    doc.font('Helvetica').fontSize(8);
    const noticeWidth = this.contentWidth(doc);
    if (
      doc.y + doc.heightOfString(model.notice, { width: noticeWidth }) >
      this.bottom(doc)
    ) {
      doc.addPage();
    }
    doc
      .fillColor(MUTED)
      .text(model.notice, MARGIN, doc.y, { width: noticeWidth });
    this.footers(doc, model);
    doc.end();
    return done;
  }

  private contentWidth(doc: PDFKit.PDFDocument): number {
    return doc.page.width - 2 * MARGIN;
  }

  private bottom(doc: PDFKit.PDFDocument): number {
    return doc.page.height - MARGIN - FOOTER_SPACE;
  }

  private header(doc: PDFKit.PDFDocument, model: SterilizationPdfModel): void {
    doc
      .font('Helvetica-Bold')
      .fontSize(16)
      .fillColor('black')
      .text(model.title, MARGIN, MARGIN);
    doc
      .font('Helvetica-Bold')
      .fontSize(11)
      .text(`${model.clinicName} · ${model.locationName}`);
    doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(model.periodLabel);
    doc.text(model.generatedLabel);
    if (model.warning) {
      doc
        .font('Helvetica-Bold')
        .fontSize(9)
        .fillColor(WARNING)
        .text(model.warning, { width: this.contentWidth(doc) });
    }
    doc.fillColor('black').moveDown();
  }

  private columnHeader(doc: PDFKit.PDFDocument): void {
    const top = doc.y;
    const height = 18;
    doc
      .rect(MARGIN, top, this.contentWidth(doc), height)
      .fill(HEADER_FILL)
      .fillColor('black');
    doc.font('Helvetica-Bold').fontSize(8);
    let x = MARGIN;
    for (const col of COLUMNS) {
      doc.text(col.label, x + CELL_PADDING, top + 5, {
        width: col.width - 2 * CELL_PADDING,
        lineBreak: false,
      });
      x += col.width;
    }
    doc.y = top + height;
  }

  private rowHeight(doc: PDFKit.PDFDocument, row: SterilizationPdfRow): number {
    doc.font('Helvetica').fontSize(7.5);
    const tallest = Math.max(
      ...COLUMNS.map((col) =>
        doc.heightOfString(row[col.key], {
          width: col.width - 2 * CELL_PADDING,
        }),
      ),
    );
    return tallest + 2 * CELL_PADDING + 2;
  }

  private row(
    doc: PDFKit.PDFDocument,
    row: SterilizationPdfRow,
    height: number,
  ): void {
    const top = doc.y;
    doc.font('Helvetica').fontSize(7.5).fillColor('black');
    let x = MARGIN;
    for (const col of COLUMNS) {
      doc.text(row[col.key], x + CELL_PADDING, top + CELL_PADDING + 1, {
        width: col.width - 2 * CELL_PADDING,
      });
      x += col.width;
    }
    doc
      .moveTo(MARGIN, top + height)
      .lineTo(MARGIN + this.contentWidth(doc), top + height)
      .lineWidth(0.5)
      .strokeColor(RULE)
      .stroke();
    doc.y = top + height;
  }

  /** Pie de cada página: de qué sede es (una hoja suelta se identifica) y su número. */
  private footers(doc: PDFKit.PDFDocument, model: SterilizationPdfModel): void {
    const { start, count } = doc.bufferedPageRange();
    for (let i = start; i < start + count; i++) {
      doc.switchToPage(i);
      // Sin margen inferior mientras se pinta el pie: si no, pdfkit abriría
      // otra página al escribir por debajo de él.
      const margin = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      const y = doc.page.height - MARGIN - 10;
      doc
        .font('Helvetica')
        .fontSize(8)
        .fillColor(MUTED)
        .text(
          `${model.title} · ${model.locationName} · ${model.periodLabel}`,
          MARGIN,
          y,
          { lineBreak: false },
        )
        .text(`Página ${i - start + 1} de ${count}`, MARGIN, y, {
          width: this.contentWidth(doc),
          align: 'right',
          lineBreak: false,
        });
      doc.page.margins.bottom = margin;
    }
  }
}
