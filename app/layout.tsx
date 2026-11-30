import type React from "react"
import type { Metadata } from "next"
import { Inter } from "next/font/google"
import "./globals.css"
import { AuthProvider } from "@/components/auth-provider"
import { Toaster } from "@/components/ui/sonner"
import { UpdateBanner } from "@/components/update-banner"

const inter = Inter({ subsets: ["latin"] })

export const metadata: Metadata = {
  title: "Order to Payment",
  description: "Complete Order To Payment Management System",
  generator: 'v0.dev',
  icons: {
    icon: "/divine-logo.svg",
  },
}

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang="en">
      <body className={inter.className}>
        <AuthProvider>
          {children}
        </AuthProvider>
        <Toaster />
        <UpdateBanner />
      </body>
    </html>
  )
}
