"use client"

import type React from "react"
import { useState, useEffect } from "react"
import { useAuth } from "@/components/auth-provider"
import { Sidebar } from "./sidebar"
import { MainNav } from "./main-nav"
import { Footer } from "./footer"
import { useRouter } from "next/navigation"

// fitViewport: the page fills the screen below the header and above the footer and does NOT scroll
// itself -- the page's own table/card scrolls inside (like Lead-To-Order). Default keeps the old
// behaviour (whole page scrolls).
// bare: only the sign-in check and the page itself, no sidebar / header / footer (Warehouse Monitor on an external screen).
// flush: no padding around the page, so a full-bleed card can touch the sidebar / header / footer.
export function MainLayout({ children, fitViewport = false, flush = false, bare = false }: { children: React.ReactNode; fitViewport?: boolean; flush?: boolean; bare?: boolean }) {
  const { isAuthenticated, isLoading } = useAuth()
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  // Desktop icon-rail mode, remembered per browser; read after mount so SSR markup stays stable.
  const [collapsed, setCollapsed] = useState(false)
  useEffect(() => { setCollapsed(localStorage.getItem("sidebarCollapsed") === "1") }, [])
  const toggleCollapsed = () => setCollapsed((c) => { localStorage.setItem("sidebarCollapsed", c ? "0" : "1"); return !c })
  const router = useRouter()

  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      router.push("/login")
    }
  }, [isAuthenticated, isLoading, router])

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-2 border-primary border-t-transparent mx-auto"></div>
          <p className="mt-4 text-sm text-muted-foreground">Loading workspace...</p>
        </div>
      </div>
    )
  }

  if (!isAuthenticated) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-2 border-primary border-t-transparent mx-auto"></div>
          <p className="mt-4 text-sm text-muted-foreground">Redirecting to login...</p>
        </div>
      </div>
    )
  }

  if (bare) return <div className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">{children}</div>

  return (
    <div className={`bg-background text-foreground flex flex-col ${fitViewport ? "h-dvh overflow-hidden" : "min-h-screen"}`}>
      <Sidebar mobileOpen={mobileMenuOpen} onMobileOpenChange={setMobileMenuOpen} collapsed={collapsed} onToggleCollapsed={toggleCollapsed} />
      <div className={`${collapsed ? "md:pl-14" : "md:pl-64"} md:transition-[padding] md:duration-300 motion-reduce:transition-none flex flex-col flex-1 min-w-0 overflow-x-hidden ${fitViewport ? "min-h-0" : "min-h-screen"}`}>
        <MainNav onOpenMobileMenu={() => setMobileMenuOpen(true)} />
        <main className={`flex-1 flex flex-col min-h-0 min-w-0 w-full ${flush ? "" : "p-3 md:p-4"} ${fitViewport ? "overflow-hidden" : ""}`}>
          {children}
        </main>
        <Footer />
      </div>
    </div>
  )
}

