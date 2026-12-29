import type { Metadata } from 'next';
import { Plus_Jakarta_Sans, JetBrains_Mono } from 'next/font/google';
import './globals.css';

const plusJakarta = Plus_Jakarta_Sans({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-plus-jakarta',
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  weight: ['400', '500', '600'],
  variable: '--font-jetbrains-mono',
});

export const metadata: Metadata = {
  title: 'Deskline — Cloud-to-Local Coding Agent Bridge',
  description:
    'Zero-API-key bridge connecting cloud coding agents directly to your local computer files and terminal with live approval controls.',
  openGraph: {
    title: 'Deskline — Cloud-to-Local Coding Agent Bridge',
    description:
      'Zero-API-key bridge connecting cloud coding agents directly to your local computer files and terminal with live approval controls.',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Deskline — Cloud-to-Local Coding Agent Bridge',
    description:
      'Zero-API-key bridge connecting cloud coding agents directly to your local computer files and terminal with live approval controls.',
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="en"
      className={`${plusJakarta.variable} ${jetbrainsMono.variable}`}
      suppressHydrationWarning
    >
      <body className="font-sans" suppressHydrationWarning>
        {children}
      </body>
    </html>
  );
}
