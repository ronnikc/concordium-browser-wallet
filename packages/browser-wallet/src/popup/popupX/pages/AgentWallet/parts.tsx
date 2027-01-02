import React, { useState } from 'react';

export function Robot() {
    return (
        <svg
            width="22"
            height="22"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            aria-hidden="true"
        >
            <path d="M12 3v4M2 12v4m20-4v4M8 18h8" />
            <circle cx="12" cy="3" r="1.4" />
            <rect x="4" y="7" width="16" height="14" rx="4" />
            <path d="M9 12v2m6-2v2" />
        </svg>
    );
}
export function Row({ title, children }: { title: string; children: React.ReactNode }) {
    return (
        <div className="aw-row">
            <span>{title}</span>
            <strong>{children}</strong>
        </div>
    );
}
export function Copy({ value }: { value: string }) {
    const [status, setStatus] = useState('Copy instructions');
    async function copy() {
        try {
            await navigator.clipboard.writeText(value);
            setStatus('Copied');
        } catch {
            setStatus('Select and copy manually');
        }
    }
    return (
        <button type="button" className="aw-copy" onClick={copy}>
            <svg
                width="15"
                height="16"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                aria-hidden="true"
            >
                <rect x="5" y="5" width="9" height="10" rx="2" />
                <path d="M3 11H2V2h9v1" />
            </svg>
            <span aria-live="polite">{status}</span>
        </button>
    );
}
export function Amount({ label, value, change }: { label: string; value: string; change: (text: string) => void }) {
    return (
        <label>
            {label}
            <input
                type="text"
                inputMode="decimal"
                value={value}
                maxLength={40}
                placeholder="0.00"
                onFocus={(e) => {
                    if (/^0(\.0+)?$/.test(e.currentTarget.value)) change('');
                }}
                onChange={(e) => change(e.currentTarget.value)}
            />
        </label>
    );
}
