'use client'

import { QRCodeSVG } from 'qrcode.react'
import { Printer } from 'lucide-react'

export interface PaperSheetData {
    eventTitle: string
    when: string
    organizer: string
    batchNo: number
    tierName: string
    price: string
    excluded: number
    tickets: { serial: string; code: string }[]
}

/**
 * A4 sheet, 8 tickets a page (2 × 4), dashed cut lines.
 *
 * The QR holds ONLY the credential (HHP1-…): upper-case hex so the QR stays
 * small and scans fast. It is asleep until a seller sells it, so a stolen
 * sheet gets nobody in.
 */
export function PaperTicketSheet({ data }: { data: PaperSheetData }) {
    const pages: { serial: string; code: string }[][] = []
    for (let i = 0; i < data.tickets.length; i += 8) pages.push(data.tickets.slice(i, i + 8))

    return (
        <div className="paper-root">
            <style>{`
                @page { size: A4 portrait; margin: 8mm; }
                .paper-root { background: #e9e9ec; min-height: 100vh; padding: 24px 0 48px; color: #111; }
                .paper-bar { max-width: 210mm; margin: 0 auto 16px; display: flex; gap: 16px; align-items: center;
                             background: #fff; border: 1px solid #d4d4d8; border-radius: 12px; padding: 12px 16px; font-size: 14px; }
                .paper-bar b { font-weight: 600; }
                .paper-bar .warn { color: #a16207; font-size: 12px; margin-top: 2px; }
                .paper-bar button { margin-left: auto; display: inline-flex; align-items: center; gap: 8px; background: #111; color: #fff;
                                    border-radius: 8px; padding: 8px 14px; font-weight: 600; }
                .paper-page { width: 194mm; height: 281mm; margin: 0 auto 16px; background: #fff; display: grid;
                              grid-template-columns: 1fr 1fr; grid-template-rows: repeat(4, 1fr);
                              box-shadow: 0 1px 3px rgba(0,0,0,.15); page-break-after: always; break-after: page; }
                .paper-page:last-child { page-break-after: auto; break-after: auto; }
                .paper-ticket { border: 0.3mm dashed #9ca3af; padding: 5mm; display: grid; grid-template-columns: 1fr 36mm;
                                gap: 4mm; overflow: hidden; font-family: ui-sans-serif, system-ui, sans-serif; }
                .paper-ticket .left { display: flex; flex-direction: column; min-width: 0; }
                .paper-ticket .org { font-size: 2.6mm; text-transform: uppercase; letter-spacing: .08em; color: #6b7280; }
                .paper-ticket .title { font-size: 4.6mm; font-weight: 700; line-height: 1.15; margin-top: 1mm;
                                       display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
                .paper-ticket .when { font-size: 3mm; margin-top: 1.5mm; color: #374151; }
                .paper-ticket .tier { font-size: 3.4mm; font-weight: 600; margin-top: auto; }
                .paper-ticket .serial { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 5mm; font-weight: 700; letter-spacing: .04em; }
                .paper-ticket .note { font-size: 2.3mm; color: #6b7280; margin-top: 1mm; line-height: 1.3; }
                .paper-ticket .right { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 1.5mm; }
                .paper-ticket .right svg { width: 34mm; height: 34mm; }
                .paper-ticket .brand { font-size: 2.3mm; color: #6b7280; letter-spacing: .06em; }
                @media print {
                    .paper-root { background: #fff; padding: 0; }
                    .paper-bar, .bg-noise { display: none !important; }
                    .paper-page { margin: 0; box-shadow: none; }
                }
            `}</style>

            <div className="paper-bar">
                <div>
                    <div><b>Batch P{data.batchNo}</b> · {data.tickets.length} tickets · {pages.length} page{pages.length === 1 ? '' : 's'} · A4</div>
                    <div className="warn">
                        Keep this page private and close it after printing. Each QR is a real ticket once sold.
                        {data.excluded > 0 && ` ${data.excluded} already sold or voided were left out.`}
                    </div>
                </div>
                <button type="button" onClick={() => window.print()}>
                    <Printer className="h-4 w-4" /> Print
                </button>
            </div>

            {data.tickets.length === 0 ? (
                <div className="paper-bar">Nothing to print. Every ticket in this batch is already sold or voided.</div>
            ) : pages.map((page, pi) => (
                <div className="paper-page" key={pi}>
                    {page.map((t) => (
                        <div className="paper-ticket" key={t.serial}>
                            <div className="left">
                                <div className="org">{data.organizer}</div>
                                <div className="title">{data.eventTitle}</div>
                                <div className="when">{data.when}</div>
                                <div className="tier">{data.tierName} · {data.price}</div>
                                <div className="serial">{t.serial}</div>
                                <div className="note">Not valid until sold by an official seller. One entry. Show this QR at the door.</div>
                            </div>
                            <div className="right">
                                <QRCodeSVG value={t.code} level="M" marginSize={0} />
                                <div className="brand">HANGHUT</div>
                            </div>
                        </div>
                    ))}
                </div>
            ))}
        </div>
    )
}
