/**
 * Task runner per l'Analisi di Struttura Societaria.
 * Spec v2.3 §9, §14.3 (WP10).
 *
 * Caratteristiche:
 * - Input strutturato su obiettivi, soggetti, giurisdizioni, attività e fonti normative fornite.
 * - Validazione JSON conforme allo schema fisso a 7 sezioni:
 *   1. Fatti
 *   2. Opzioni di struttura (titolo, descrizione, pro, contro)
 *   3. Rischi fiscali
 *   4. Rischi AML / Compliance
 *   5. Raccomandazione dello studio
 *   6. Organigramma testuale
 *   7. Fonti normative con riscontro data
 * - Marcatura automatica "DA VERIFICARE" per affermazioni prive di fonte validata.
 * - Watermark permanente "BOZZA DI LAVORO INTERNA" finché non approvato.
 */

export interface NormativeSource {
  id?: string;
  titolo: string;
  riferimento?: string;
  url?: string;
  consultedAt?: string;
}

export interface StructureAnalysisInput {
  obiettivi: string[];
  soggettiERuoli: Array<{ nome: string; ruolo: string; residenza?: string }>;
  giurisdizioni: string[];
  attivita: string;
  vincoli?: string;
  fonti?: NormativeSource[];
}

export interface StructureAnalysisOutput {
  fatti: string[];
  opzioni: Array<{
    titolo: string;
    descrizione: string;
    pro: string[];
    contro: string[];
  }>;
  rischiFiscali: string[];
  rischiAml: string[];
  raccomandazione: string;
  organigrammaTestuale: string;
  fonti: Array<{
    titolo: string;
    riferimento?: string;
    data: string;
    verificato: boolean;
  }>;
}

export class StructureAnalysisTask {
  preparePromptContext(input: StructureAnalysisInput): Record<string, unknown> {
    const soggettiStr = input.soggettiERuoli
      .map((s) => `- ${s.nome}: ruolo ${s.ruolo}${s.residenza ? ` (residenza/sede: ${s.residenza})` : ''}`)
      .join('\n');

    const fontiStr =
      input.fonti && input.fonti.length > 0
        ? input.fonti
            .map(
              (f) =>
                `- ${f.titolo} (Rif: ${f.riferimento || 'n/d'}, Consultato il: ${f.consultedAt || new Date().toISOString().split('T')[0]})`,
            )
            .join('\n')
        : 'Nessuna fonte normativa specifica fornita a priori. Tutte le affermazioni normative devono riportare verified: false.';

    return {
      obiettivi: input.obiettivi.map((o) => `• ${o}`).join('\n'),
      soggettiERuoli: soggettiStr,
      giurisdizioni: input.giurisdizioni.join(', '),
      attivita: input.attivita,
      vincoli: input.vincoli || 'Nessun vincolo particolare specificato.',
      fontiRegistrate: fontiStr,
    };
  }

  /**
   * Converte il JSON validato in un documento formattato con disclaimer e marcatura DA VERIFICARE.
   */
  formatDocument(data: StructureAnalysisOutput, isApproved = false): string {
    const headerWatermark = isApproved
      ? 'DOCUMENTO APPROVATO DALLO STUDIO'
      : '⚠️ BOZZA DI LAVORO INTERNA — NON DIVULGARE AL CLIENTE PRIMA DELL’APPROVAZIONE';

    const opzioniText = data.opzioni
      .map(
        (o, idx) => `
### Opzione ${idx + 1}: ${o.titolo}
${o.descrizione}

**Vantaggi (PRO):**
${o.pro.map((p) => `- ${p}`).join('\n')}

**Criticità (CONTRO):**
${o.contro.map((c) => `- ${c}`).join('\n')}`,
      )
      .join('\n\n');

    const fontiText = data.fonti
      .map((f) => {
        const badge = f.verificato ? '✅ Verificata' : '⚠️ [DA VERIFICARE]';
        return `- ${badge}: **${f.titolo}** (${f.riferimento || 'Rif. generale'}) — Data: ${f.data}`;
      })
      .join('\n');

    return `# ANALISI DI STRUTTURA SOCIETARIA PRELIMINARE
*${headerWatermark}*

---

## 1. Quadro dei Fatti ed Esigenze
${data.fatti.map((f) => `- ${f}`).join('\n')}

## 2. Opzioni di Strutturazione Valutate
${opzioniText}

## 3. Analisi dei Rischi Fiscali
${data.rischiFiscali.map((r) => `- ${r}`).join('\n')}

## 4. Presidi di Compliance AML & Sostanza Economica
${data.rischiAml.map((a) => `- ${a}`).join('\n')}

## 5. Raccomandazione Conclusiva dello Studio
${data.raccomandazione}

## 6. Schema Partecipativo ed Organigramma
\`\`\`
${data.organigrammaTestuale}
\`\`\`

## 7. Registro Fonti e Riferimenti Normativi
${fontiText}

---
*Documento generato dall'AI Layer di BluMan con supervisione professionale.*
`;
  }
}
