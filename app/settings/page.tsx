"use client"

import { useState, useEffect } from "react"
import { MainLayout } from "@/components/layout/main-layout"
import { useAuth } from "@/components/auth-provider"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Checkbox } from "@/components/ui/checkbox"
import { Badge } from "@/components/ui/badge"
import { Tabs, TabsContent } from "@/components/ui/tabs"
import { Plus, Edit, Trash2, RefreshCw, Clock, Save, Eye, EyeOff, Lock, ListTree, Search } from "lucide-react"
import { toast } from "@/components/ui/use-toast"
import { TAT_STAGE_OPTIONS, minutesToDHM, dhmToMinutes, formatDHM } from "./tat-helpers"
import { formatCategoryLabel } from "./dropdown-helpers"
import { ORDER_LOCATIONS, ALL_LOCATIONS } from "@/lib/locations"
import { StatusTabs, useConfirmDialog } from "@/components/shared"

// Same values as login.job_role (ACCESS_AND_DASHBOARD_RULES.md), the ones OTP has work for.
const JOB_ROLES = [
  { value: "admin", label: "Admin" },
  { value: "crm", label: "CRM" },
  { value: "warehouse", label: "Warehouse" },
  { value: "accountant", label: "Accountant" },
  { value: "calibration", label: "Calibration" },
]

interface User {
  id: string
  username: string
  fullName: string
  password: string
  role: "admin" | "user"
  assignedSteps: string[]
  assignedCrmNames: string[]
  location: string
  jobRole: string
  isHod: boolean
}

interface StageTat {
  id: string
  stage_key: string
  stage_label: string
  tat_minutes: number
  description: string
  updated_at?: string
}

interface DropdownOption {
  id: string
  category: string
  value: string
  sort_order: number
}

// Kept in sync with the sidebar's own menuItems (components/layout/sidebar.tsx).
const allSteps = [
  { id: "dashboard", label: "Dashboard" },
  { id: "order-acceptable", label: "Order Acceptable" },
  { id: "proforma-invoice", label: "Pro-Forma Invoice" },
  { id: "packing-list", label: "Packing List" },
  { id: "indent-creation", label: "Indent Creation" },
  { id: "pre-invoice", label: "Pre Invoice Details" },
  { id: "delivery-note-for-invoice", label: "Delivery Note (Inv.)" },
  { id: "make-invoice", label: "Make Invoice" },
  { id: "calibration", label: "Calibration Certificate" },
  { id: "certificate-hardcopy", label: "Certi. Hardcopy" },
  { id: "packaging-transport", label: "Packaging and Dispatch" },
  { id: "delivery-report", label: "Delivery Report" },
  { id: "delivery-note", label: "Delivery Note" },
  { id: "credit-note", label: "Credit Note" },
  { id: "order-cancel", label: "Order Cancel" },
  { id: "client-master", label: "Client Master" },
  { id: "warehouse-monitor", label: "Warehouse Monitor" },
  { id: "settings", label: "Settings" },
]

export default function SettingsPage() {
  const { user: currentUser } = useAuth()
  const { askConfirm, confirmDialog } = useConfirmDialog()

  // Tab state
  const [activeTab, setActiveTab] = useState<"users" | "tat" | "dropdown">("users")

  // Users State
  const [users, setUsers] = useState<User[]>([])
  const [isUserDialogOpen, setIsUserDialogOpen] = useState(false)
  const [editingUser, setEditingUser] = useState<User | null>(null)
  const [userLoading, setUserLoading] = useState(true)
  const [userSearch, setUserSearch] = useState("")
  const [accessUser, setAccessUser] = useState<User | null>(null)
  const [showPassword, setShowPassword] = useState(false)
  const [visiblePasswords, setVisiblePasswords] = useState<Set<string>>(new Set())
  // False when the server couldn't verify an admin session (e.g. logged in
  // before session cookies existed) — passwords are withheld, not empty.
  const [passwordsVisible, setPasswordsVisible] = useState(true)
  const [userFormData, setUserFormData] = useState({
    username: "",
    fullName: "",
    password: "",
    role: "user" as "admin" | "user",
    assignedSteps: [] as string[],
    assignedCrmNames: [] as string[],
    location: "" as string,
    jobRole: "" as string,
    isHod: false,
  })
  const [crmNameOptions, setCrmNameOptions] = useState<string[]>([])

  // TAT State
  const [stageTats, setStageTats] = useState<StageTat[]>([])
  const [tatLoading, setTatLoading] = useState(true)
  const [isTatDialogOpen, setIsTatDialogOpen] = useState(false)
  const [editingTat, setEditingTat] = useState<StageTat | null>(null)
  const [tatFormData, setTatFormData] = useState({
    days: "0",
    hours: "0",
    minutes: "0",
    totalMinutes: 0,
    description: "",
  })
  const [savingTat, setSavingTat] = useState(false)

  // Dropdown State
  const [dropdownOptions, setDropdownOptions] = useState<DropdownOption[]>([])
  const [dropdownLoading, setDropdownLoading] = useState(true)
  const [isDropdownDialogOpen, setIsDropdownDialogOpen] = useState(false)
  const [editingDropdownOption, setEditingDropdownOption] = useState<DropdownOption | null>(null)
  const [dropdownFormData, setDropdownFormData] = useState({
    category: "",
    value: "",
  })
  const [dropdownCardFilters, setDropdownCardFilters] = useState<Record<string, string>>({})
  const [savingDropdown, setSavingDropdown] = useState(false)

  // Fetch users from Supabase API
  const fetchUsers = async () => {
    setUserLoading(true)
    try {
      const response = await fetch("/api/otp-supabase/users")
      const result = await response.json()

      if (result.success && Array.isArray(result.data)) {
        const usersData: User[] = result.data.map((u: any) => ({
          id: u.id,
          username: u.username,
          fullName: u.full_name,
          password: u.password_hash || "",
          role: u.role || "user",
          assignedSteps: Array.isArray(u.assigned_steps) ? u.assigned_steps : [],
          assignedCrmNames: Array.isArray(u.assigned_crm_names) ? u.assigned_crm_names : [],
          location: u.location || "",
          jobRole: u.job_role || "",
          isHod: u.is_hod === true,
        }))
        setUsers(usersData)
        setPasswordsVisible(result.passwordsVisible === true)
      }
    } catch (error) {
      console.error("Error fetching users:", error)
    } finally {
      setUserLoading(false)
    }
  }

  // Fetch Stage TAT from Supabase API
  const fetchStageTats = async () => {
    setTatLoading(true)
    try {
      const response = await fetch("/api/otp-supabase/tat")
      const result = await response.json()

      if (result.success && Array.isArray(result.data)) {
        setStageTats(result.data)
      }
    } catch (error) {
      console.error("Error fetching TAT data:", error)
      toast({
        title: "Failed to load TAT data",
        description: "Could not fetch stage TAT settings from database.",
        variant: "destructive",
      })
    } finally {
      setTatLoading(false)
    }
  }

  // Fetch distinct otp_orders.crm_name values for the User Management CRM
  // Name Access multi-select.
  const fetchCrmNameOptions = async () => {
    try {
      const response = await fetch("/api/otp-supabase/crm-names")
      const result = await response.json()
      if (result.success && Array.isArray(result.data)) {
        setCrmNameOptions(result.data)
      }
    } catch (error) {
      console.error("Error fetching CRM name options:", error)
    }
  }

  // Fetch dropdown options from Supabase API
  const fetchDropdownOptions = async () => {
    setDropdownLoading(true)
    try {
      const response = await fetch("/api/otp-supabase/dropdowns")
      const result = await response.json()

      if (result.success && Array.isArray(result.data)) {
        setDropdownOptions(result.data)
      }
    } catch (error) {
      console.error("Error fetching dropdown options:", error)
      toast({
        title: "Failed to load dropdowns",
        description: "Could not fetch dropdown options from database.",
        variant: "destructive",
      })
    } finally {
      setDropdownLoading(false)
    }
  }

  useEffect(() => {
    fetchUsers()
    fetchStageTats()
    fetchDropdownOptions()
    fetchCrmNameOptions()
  }, [])

  const togglePasswordVisibility = (userId: string) => {
    setVisiblePasswords((prev) => {
      const next = new Set(prev)
      if (next.has(userId)) next.delete(userId)
      else next.add(userId)
      return next
    })
  }

  const handleRefresh = () => {
    if (activeTab === "users") fetchUsers()
    else if (activeTab === "dropdown") fetchDropdownOptions()
    else fetchStageTats()
  }

  // User Handlers
  const handleAddUser = () => {
    setEditingUser(null)
    setUserFormData({
      username: "",
      fullName: "",
      password: "",
      role: "user",
      assignedSteps: [],
      assignedCrmNames: [],
      location: "",
      jobRole: "",
      isHod: false,
    })
    setShowPassword(false)
    setIsUserDialogOpen(true)
  }

  const handleEditUser = (user: User) => {
    setEditingUser(user)
    setUserFormData({
      username: user.username,
      fullName: user.fullName,
      password: user.password,
      role: user.role === "admin" ? "admin" : "user",
      // A pre-existing admin's stored assignedSteps might predate this
      // full-access rule — normalize it to every step the moment the dialog
      // opens, same as a fresh admin selection would.
      assignedSteps: user.role === "admin" ? allSteps.map((s) => s.id) : user.assignedSteps,
      assignedCrmNames: user.role === "admin" ? crmNameOptions : user.assignedCrmNames || [],
      location: user.role === "admin" ? ALL_LOCATIONS : user.location || "",
      jobRole: user.jobRole,
      isHod: user.isHod,
    })
    setShowPassword(true)
    setIsUserDialogOpen(true)
  }

  // Admins always get every page — picking "Admin" auto-checks (and locks)
  // every step in the grid below, so the stored assignedSteps never drifts
  // out of sync with what an admin actually sees in the sidebar.
  const handleRoleChange = (value: "admin" | "user") => {
    setUserFormData((prev) => ({
      ...prev,
      role: value,
      assignedSteps: value === "admin" ? allSteps.map((s) => s.id) : prev.assignedSteps,
      assignedCrmNames: value === "admin" ? crmNameOptions : prev.assignedCrmNames,
    }))
  }

  const handleDeleteUser = async (userId: string) => {
    const userToDelete = users.find((u) => u.id === userId)
    if (!userToDelete) return

    try {
      const response = await fetch(`/api/otp-supabase/users?id=${encodeURIComponent(userId)}`, {
        method: "DELETE",
      })

      const result = await response.json()

      if (result.success) {
        await fetchUsers()
        toast({
          title: "User deleted",
          description: `${userToDelete.username} has been removed successfully.`,
        })
      } else {
        throw new Error(result.error || "Delete failed")
      }
    } catch (error: any) {
      console.error("Error deleting user:", error)
      toast({
        title: "Error",
        description: error.message || "Failed to delete user. Please try again.",
        variant: "destructive",
      })
    }
  }

  const handleUserSubmit = async () => {
    if (!userFormData.username || !userFormData.fullName || (!editingUser && !userFormData.password)) {
      toast({
        title: "Missing information",
        description: "Please fill in all required fields.",
        variant: "destructive",
      })
      return
    }

    // Safety net: an admin always gets every step, regardless of what the
    // checkbox grid happened to hold when Save was clicked.
    const finalAssignedSteps = userFormData.role === "admin" ? allSteps.map((s) => s.id) : userFormData.assignedSteps
    const finalAssignedCrmNames = userFormData.role === "admin" ? crmNameOptions : userFormData.assignedCrmNames
    // Admins see every location; a user with none set yet is unrestricted
    // until one is picked (see lib/access.ts).
    const finalLocation = userFormData.role === "admin" ? ALL_LOCATIONS : userFormData.location || null

    try {
      let response: Response
      if (editingUser) {
        response = await fetch("/api/otp-supabase/users", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: editingUser.id,
            username: userFormData.username,
            fullName: userFormData.fullName,
            password: userFormData.password || undefined,
            role: userFormData.role,
            assignedSteps: finalAssignedSteps,
            assignedCrmNames: finalAssignedCrmNames,
            location: finalLocation,
            jobRole: userFormData.jobRole,
            isHod: userFormData.isHod,
          }),
        })
      } else {
        response = await fetch("/api/otp-supabase/users", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            username: userFormData.username,
            fullName: userFormData.fullName,
            password: userFormData.password,
            role: userFormData.role,
            assignedSteps: finalAssignedSteps,
            assignedCrmNames: finalAssignedCrmNames,
            location: finalLocation,
            jobRole: userFormData.jobRole,
            isHod: userFormData.isHod,
          }),
        })
      }

      const result = await response.json()

      if (result.success) {
        await fetchUsers()
        setIsUserDialogOpen(false)
        toast({
          title: editingUser ? "User updated" : "User created",
          description: `${userFormData.username} has been ${editingUser ? "updated" : "created"} successfully.`,
        })
      } else {
        throw new Error(result.error || "Operation failed")
      }
    } catch (error: any) {
      console.error("Error saving user:", error)
      toast({
        title: "Error",
        description: error.message || "Failed to save user. Please try again.",
        variant: "destructive",
      })
    }
  }

  const handleStepChange = (stepId: string, checked: boolean) => {
    if (checked) {
      setUserFormData((prev) => ({
        ...prev,
        assignedSteps: [...prev.assignedSteps, stepId],
      }))
    } else {
      setUserFormData((prev) => ({
        ...prev,
        assignedSteps: prev.assignedSteps.filter((s) => s !== stepId),
      }))
    }
  }

  const handleCrmNameChange = (name: string, checked: boolean) => {
    if (checked) {
      setUserFormData((prev) => ({
        ...prev,
        assignedCrmNames: [...prev.assignedCrmNames, name],
      }))
    } else {
      setUserFormData((prev) => ({
        ...prev,
        assignedCrmNames: prev.assignedCrmNames.filter((n) => n !== name),
      }))
    }
  }

  // TAT Handlers
  const handleEditTat = (tat: StageTat) => {
    setEditingTat(tat)
    const { days, hours, minutes } = minutesToDHM(tat.tat_minutes || 0)

    setTatFormData({
      days: String(days),
      hours: String(hours),
      minutes: String(minutes),
      totalMinutes: tat.tat_minutes || 0,
      description: tat.description || "",
    })
    setIsTatDialogOpen(true)
  }

  const handleTatFieldChange = (field: "days" | "hours" | "minutes", val: string) => {
    const numVal = Math.max(0, parseInt(val, 10) || 0)
    const newDays = field === "days" ? numVal : Math.max(0, parseInt(tatFormData.days, 10) || 0)
    const newHours = field === "hours" ? numVal : Math.max(0, parseInt(tatFormData.hours, 10) || 0)
    const newMinutes = field === "minutes" ? numVal : Math.max(0, parseInt(tatFormData.minutes, 10) || 0)

    const calculatedTotal = dhmToMinutes(newDays, newHours, newMinutes)

    setTatFormData((prev) => ({
      ...prev,
      [field]: val,
      totalMinutes: calculatedTotal,
    }))
  }

  const handleTatSave = async () => {
    if (!editingTat) return

    setSavingTat(true)
    try {
      const response = await fetch("/api/otp-supabase/tat", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: editingTat.id,
          stage_key: editingTat.stage_key,
          tat_minutes: tatFormData.totalMinutes,
          description: tatFormData.description,
        }),
      })

      const result = await response.json()

      if (result.success) {
        await fetchStageTats()
        setIsTatDialogOpen(false)
        toast({
          title: "TAT updated",
          description: `Turnaround Time for ${editingTat.stage_label} set to ${formatDHM(tatFormData.totalMinutes)}.`,
        })
      } else {
        throw new Error(result.error || "Failed to save TAT")
      }
    } catch (error: any) {
      console.error("Error saving TAT:", error)
      toast({
        title: "Save Failed",
        description: error.message || "Failed to save TAT. Please try again.",
        variant: "destructive",
      })
    } finally {
      setSavingTat(false)
    }
  }

  // Dropdown Handlers — values only; categories themselves are fixed
  // (whatever otp_dropdown already has rows for), enforced both here (the
  // Select only lists existing categories) and server-side in the POST
  // handler.
  const dropdownCategories = Array.from(new Set(dropdownOptions.map((o) => o.category))).sort()
  const dropdownGroups = dropdownCategories.map((category) => ({
    category,
    options: dropdownOptions.filter((o) => o.category === category),
  }))

  const setDropdownCardFilter = (category: string, term: string) =>
    setDropdownCardFilters((prev) => ({ ...prev, [category]: term }))

  const handleAddDropdownValue = (category: string) => {
    setEditingDropdownOption(null)
    setDropdownFormData({ category, value: "" })
    setIsDropdownDialogOpen(true)
  }

  const handleEditDropdownValue = (option: DropdownOption) => {
    setEditingDropdownOption(option)
    setDropdownFormData({ category: option.category, value: option.value })
    setIsDropdownDialogOpen(true)
  }

  const handleDeleteDropdownValue = (option: DropdownOption) => {
    askConfirm(
      {
        title: "Delete Dropdown Value",
        message: `Delete "${option.value}" from ${formatCategoryLabel(option.category)}?`,
        confirmText: "Delete",
        destructive: true,
      },
      async () => {
        try {
          const response = await fetch(`/api/otp-supabase/dropdowns?id=${encodeURIComponent(option.id)}`, {
            method: "DELETE",
          })
          const result = await response.json()

          if (result.success) {
            await fetchDropdownOptions()
            toast({ title: "Value deleted", description: `"${option.value}" removed from ${formatCategoryLabel(option.category)}.` })
          } else {
            throw new Error(result.error || "Delete failed")
          }
        } catch (error: any) {
          console.error("Error deleting dropdown value:", error)
          toast({ title: "Error", description: error.message || "Failed to delete value.", variant: "destructive" })
        }
      }
    )
  }

  const handleDropdownSave = async () => {
    if (!dropdownFormData.category || !dropdownFormData.value.trim()) {
      toast({ title: "Missing information", description: "Category and value are required.", variant: "destructive" })
      return
    }

    setSavingDropdown(true)
    try {
      let response: Response
      if (editingDropdownOption) {
        response = await fetch("/api/otp-supabase/dropdowns", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: editingDropdownOption.id,
            value: dropdownFormData.value.trim(),
          }),
        })
      } else {
        response = await fetch("/api/otp-supabase/dropdowns", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            category: dropdownFormData.category,
            value: dropdownFormData.value.trim(),
          }),
        })
      }

      const result = await response.json()

      if (result.success) {
        await fetchDropdownOptions()
        setIsDropdownDialogOpen(false)
        toast({
          title: editingDropdownOption ? "Value updated" : "Value added",
          description: `"${dropdownFormData.value.trim()}" ${editingDropdownOption ? "updated in" : "added to"} ${formatCategoryLabel(dropdownFormData.category)}.`,
        })
      } else {
        throw new Error(result.error || "Failed to save value")
      }
    } catch (error: any) {
      console.error("Error saving dropdown value:", error)
      toast({ title: "Save Failed", description: error.message || "Failed to save value. Please try again.", variant: "destructive" })
    } finally {
      setSavingDropdown(false)
    }
  }

  if (currentUser?.role !== "admin") {
    return (
      <MainLayout>
        <div className="flex items-center justify-center h-64">
          <div className="text-center">
            <h2 className="text-2xl font-bold text-foreground">Access Denied</h2>
            <p className="text-muted-foreground">You don&apos;t have permission to access Settings.</p>
          </div>
        </div>
      </MainLayout>
    )
  }

  const userTerm = userSearch.trim().toLowerCase()
  const visibleUsers = userTerm ? users.filter((u) => (u.fullName || "").toLowerCase().includes(userTerm)) : users
  const accessAll =
    !!accessUser &&
    (accessUser.role === "admin" || accessUser.assignedSteps.includes("all") || accessUser.assignedSteps.length >= allSteps.length)

  return (
    <MainLayout fitViewport>
      <div className="p-0 md:p-1 gap-4 max-w-[1920px] w-full mx-auto flex-1 min-h-0 flex flex-col">
        {/* Controls Card: Tabs, Actions */}
        <div className="rounded-xl border border-border bg-card p-4 shadow-xs">
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
            <StatusTabs
              tabs={[
                { id: "users", label: "User Management", count: users.length },
                { id: "tat", label: "TAT Management", count: stageTats.length },
                { id: "dropdown", label: "Dropdowns", count: dropdownGroups.length },
              ]}
              activeTab={activeTab}
              onChange={(v) => setActiveTab(v as "users" | "tat" | "dropdown")}
              variant="segmented"
            />

            {/* Name search sits between the tabs and the action buttons */}
            <div className="flex flex-1 justify-center">
              {activeTab === "users" && (
                <div className="relative w-full sm:max-w-sm">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                  <Input
                    value={userSearch}
                    onChange={(e) => setUserSearch(e.target.value)}
                    placeholder="Search by full name..."
                    aria-label="Search users by full name"
                    className="h-9 bg-card pl-8"
                  />
                </div>
              )}
            </div>

            <div className="flex items-center gap-2 self-end sm:self-auto">
              <Button
                onClick={handleRefresh}
                variant="outline"
                size="sm"
                className="h-9 gap-1.5 text-xs font-medium border-input bg-card hover:bg-accent"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>Refresh</span>
              </Button>
              {activeTab === "users" && (
                <Button
                  size="sm"
                  onClick={handleAddUser}
                  className="h-9 gap-1.5 text-xs font-medium bg-primary text-primary-foreground hover:bg-primary/90 shadow-xs"
                >
                  <Plus className="h-4 w-4" />
                  <span>Add User</span>
                </Button>
              )}
            </div>
          </div>
        </div>

        <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as "users" | "tat" | "dropdown")} className="flex-1 min-h-0 flex flex-col">
          {/* Fixed card: the page does not scroll, the table scrolls inside it under a sticky header */}
          <Card className="rounded-xl border border-border bg-card shadow-xs overflow-hidden flex-1 min-h-0 flex flex-col">
            <CardContent className="p-0 flex-1 min-h-0 overflow-auto">
              {/* TAB 1: User Management */}
              <TabsContent value="users" className="mt-0">
                {userLoading ? (
                  <div className="flex items-center justify-center h-48">
                    <RefreshCw className="h-6 w-6 animate-spin text-primary" />
                    <span className="ml-2 text-muted-foreground">Loading users...</span>
                  </div>
                ) : (
                  <div>
                    <Table containerClassName="overflow-visible" className="[&_td]:p-1 [&_th]:px-1 [&_th]:h-9">
                      <TableHeader className="bg-secondary sticky top-0 z-10">
                        <TableRow>
                          <TableHead className="w-[100px]">Actions</TableHead>
                          <TableHead className="w-[230px]">Full Name</TableHead>
                          <TableHead className="w-[290px]">Username</TableHead>
                          <TableHead className="w-[170px]">Password</TableHead>
                          <TableHead className="w-[120px]">Role</TableHead>
                          <TableHead className="w-[160px]">Location</TableHead>
                          <TableHead>Page Access</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {visibleUsers.map((user) => (
                          <TableRow key={user.id} className="hover:bg-accent/60 transition-colors">
                            <TableCell>
                              <div className="flex gap-1">
                                <Button size="sm" variant="ghost" className="h-8 w-8 p-0" onClick={() => handleEditUser(user)} aria-label={`Edit ${user.fullName}`}>
                                  <Edit className="h-4 w-4 text-muted-foreground hover:text-primary" />
                                </Button>
                                <Button size="sm" variant="ghost" className="h-8 w-8 p-0 text-destructive hover:text-destructive hover:bg-destructive/10" onClick={() => handleDeleteUser(user.id)} aria-label={`Delete ${user.fullName}`}>
                                  <Trash2 className="h-4 w-4" />
                                </Button>
                              </div>
                            </TableCell>
                            <TableCell>{user.fullName}</TableCell>
                            <TableCell className="font-semibold text-foreground">{user.username}</TableCell>
                            <TableCell>
                              <div className="flex items-center gap-1.5 font-mono text-sm">
                                <span>
                                  {visiblePasswords.has(user.id)
                                    ? passwordsVisible
                                      ? user.password || "—"
                                      : "Log in again to view"
                                    : "••••••••"}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => togglePasswordVisibility(user.id)}
                                  className="text-muted-foreground hover:text-foreground"
                                  tabIndex={-1}
                                  aria-label={visiblePasswords.has(user.id) ? "Hide password" : "Show password"}
                                >
                                  {visiblePasswords.has(user.id) ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                                </button>
                              </div>
                            </TableCell>
                            <TableCell>
                              <Badge
                                variant={user.role === "admin" ? "default" : "secondary"}
                                className="capitalize text-xs font-semibold"
                              >
                                {user.role}
                              </Badge>
                            </TableCell>
                            <TableCell>
                              {user.role === "admin" || user.location === ALL_LOCATIONS ? (
                                <span className="text-xs text-muted-foreground">All locations</span>
                              ) : user.location ? (
                                <Badge variant="outline" className="text-xs">{user.location}</Badge>
                              ) : (
                                <Badge variant="outline" className="text-xs border-warning/40 bg-warning/15 text-warning-foreground">Not set</Badge>
                              )}
                            </TableCell>
                            <TableCell>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="h-8 gap-1.5 px-2.5 text-xs"
                                onClick={() => setAccessUser(user)}
                                aria-label={`View page access of ${user.fullName}`}
                              >
                                <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                                View
                              </Button>
                            </TableCell>
                          </TableRow>
                        ))}
                        {visibleUsers.length === 0 && (
                          <TableRow>
                            <TableCell colSpan={7} className="text-center py-12 text-muted-foreground">
                              {users.length === 0 ? "No users found in database" : "No users match your search"}
                            </TableCell>
                          </TableRow>
                        )}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </TabsContent>

              {/* TAB 2: TAT Management */}
              <TabsContent value="tat" className="mt-0">
                <div className="flex items-center justify-between px-4 py-3 border-b bg-secondary/50">
                  <p className="text-sm text-muted-foreground">
                    Each stage&apos;s planned date = the previous stage&apos;s record creation time + its TAT duration below.
                  </p>
                </div>
                {tatLoading ? (
                  <div className="flex items-center justify-center h-48">
                    <RefreshCw className="h-6 w-6 animate-spin text-primary" />
                    <span className="ml-2 text-muted-foreground">Loading stage TATs...</span>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader className="bg-secondary">
                        <TableRow>
                          <TableHead className="w-[80px]">S No.</TableHead>
                          <TableHead className="w-[220px]">Stage Name</TableHead>
                          <TableHead className="w-[180px]">TAT Duration</TableHead>
                          <TableHead>Description</TableHead>
                          <TableHead className="w-[100px] text-right">Actions</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {stageTats.map((tat, index) => (
                          <TableRow key={tat.stage_key} className="hover:bg-accent/60 transition-colors">
                            <TableCell className="font-mono text-xs text-muted-foreground font-semibold">
                              {index + 1}
                            </TableCell>
                            <TableCell>
                              <div className="font-semibold text-foreground">{tat.stage_label}</div>
                              <div className="text-xs font-mono text-muted-foreground">{tat.stage_key}</div>
                            </TableCell>
                            <TableCell>
                              <div className="font-semibold text-foreground font-mono">{formatDHM(tat.tat_minutes)}</div>
                            </TableCell>
                            <TableCell className="text-sm text-muted-foreground">
                              {tat.description || "—"}
                            </TableCell>
                            <TableCell className="text-right">
                              <Button size="sm" variant="outline" className="gap-1.5" onClick={() => handleEditTat(tat)}>
                                <Edit className="h-3.5 w-3.5 text-primary" />
                                Edit
                              </Button>
                            </TableCell>
                          </TableRow>
                        ))}
                        {stageTats.length === 0 && (
                          <TableRow>
                            <TableCell colSpan={5} className="text-center py-12 text-muted-foreground">
                              No TAT configurations found.
                            </TableCell>
                          </TableRow>
                        )}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </TabsContent>

              {/* TAB 3: Dropdown */}
              <TabsContent value="dropdown" className="mt-0">
                {dropdownLoading ? (
                  <div className="flex items-center justify-center h-48">
                    <RefreshCw className="h-6 w-6 animate-spin text-primary" />
                    <span className="ml-2 text-muted-foreground">Loading dropdowns...</span>
                  </div>
                ) : (
                  <div className="p-4 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                    {dropdownGroups.map(({ category, options }) => {
                      const filterTerm = (dropdownCardFilters[category] || "").toLowerCase()
                      const filteredOptions = filterTerm
                        ? options.filter((o) => o.value.toLowerCase().includes(filterTerm))
                        : options

                      return (
                        <Card key={category} className="flex flex-col">
                          <CardHeader className="flex flex-row items-center justify-between py-3 border-b space-y-0">
                            <div>
                              <CardTitle className="text-base">{formatCategoryLabel(category)}</CardTitle>
                              <CardDescription>{options.length} option{options.length === 1 ? "" : "s"}</CardDescription>
                            </div>
                            <Button
                              size="icon"
                              variant="outline"
                              className="h-8 w-8 text-primary border-primary/20 hover:bg-primary/10 shrink-0"
                              onClick={() => handleAddDropdownValue(category)}
                              aria-label={`Add option to ${formatCategoryLabel(category)}`}
                            >
                              <Plus className="h-4 w-4" />
                            </Button>
                          </CardHeader>
                          <CardContent className="p-3 space-y-2 flex-1">
                            <div className="relative">
                              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground h-3.5 w-3.5" />
                              <Input
                                placeholder="Filter options..."
                                value={dropdownCardFilters[category] || ""}
                                onChange={(e) => setDropdownCardFilter(category, e.target.value)}
                                className="pl-8 h-8 text-sm"
                              />
                            </div>
                            <div className="max-h-56 overflow-y-auto space-y-0.5">
                              {filteredOptions.map((option) => (
                                <div
                                  key={option.id}
                                  className="group flex items-center justify-between px-2 py-1.5 rounded-md hover:bg-accent text-sm"
                                >
                                  <span className="text-foreground truncate">{option.value}</span>
                                  <div className="flex gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
                                    <Button
                                      size="icon"
                                      variant="ghost"
                                      className="h-6 w-6"
                                      onClick={() => handleEditDropdownValue(option)}
                                      aria-label={`Edit ${option.value}`}
                                    >
                                      <Edit className="h-3.5 w-3.5 text-muted-foreground hover:text-primary" />
                                    </Button>
                                    <Button
                                      size="icon"
                                      variant="ghost"
                                      className="h-6 w-6 text-destructive hover:text-destructive hover:bg-destructive/10"
                                      onClick={() => handleDeleteDropdownValue(option)}
                                      aria-label={`Delete ${option.value}`}
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                    </Button>
                                  </div>
                                </div>
                              ))}
                              {filteredOptions.length === 0 && (
                                <p className="text-center text-xs text-muted-foreground py-4">
                                  {filterTerm ? "No matches" : "No options yet"}
                                </p>
                              )}
                            </div>
                          </CardContent>
                        </Card>
                      )
                    })}
                    {dropdownGroups.length === 0 && (
                      <p className="col-span-full text-center text-muted-foreground py-12">No dropdown categories found.</p>
                    )}
                  </div>
                )}
              </TabsContent>
            </CardContent>
          </Card>
        </Tabs>

        {/* DIALOG: User Create/Edit */}
        <Dialog open={!!accessUser} onOpenChange={(o) => { if (!o) setAccessUser(null) }}>
          <DialogContent className="max-w-md max-h-[85vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>Page Access</DialogTitle>
              <DialogDescription>{accessUser?.fullName}</DialogDescription>
            </DialogHeader>
            {accessAll ? (
              <Badge variant="outline" className="w-fit bg-success/10 text-success border-success/25 text-xs">
                All Steps (Full Access)
              </Badge>
            ) : !accessUser || accessUser.assignedSteps.length === 0 ? (
              <p className="text-sm italic text-muted-foreground">No steps assigned</p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {accessUser.assignedSteps.map((step) => (
                  <Badge key={step} variant="outline" className="text-xs bg-secondary text-foreground border-border">
                    {allSteps.find((s) => s.id === step)?.label || step}
                  </Badge>
                ))}
              </div>
            )}
          </DialogContent>
        </Dialog>

        <Dialog open={isUserDialogOpen} onOpenChange={setIsUserDialogOpen}>
          <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>{editingUser ? "Edit User Account" : "Add New User"}</DialogTitle>
              <DialogDescription>
                {editingUser ? "Update credentials, role, and assigned pipeline steps" : "Create a new user profile with specific stage permissions"}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4 pt-2">
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="username">Username *</Label>
                  <Input
                    id="username"
                    value={userFormData.username}
                    onChange={(e) => setUserFormData((prev) => ({ ...prev, username: e.target.value }))}
                    placeholder="e.g. jdoe"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="fullName">Full Name *</Label>
                  <Input
                    id="fullName"
                    value={userFormData.fullName}
                    onChange={(e) => setUserFormData((prev) => ({ ...prev, fullName: e.target.value }))}
                    placeholder="e.g. John Doe"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="password">Password {editingUser ? "" : "*"}</Label>
                  <div className="relative">
                    <Input
                      id="password"
                      type={showPassword ? "text" : "password"}
                      value={userFormData.password}
                      onChange={(e) => setUserFormData((prev) => ({ ...prev, password: e.target.value }))}
                      placeholder="Enter password"
                      className="pr-10"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((prev) => !prev)}
                      aria-label={showPassword ? "Hide password" : "Show password"}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                      tabIndex={-1}
                    >
                      {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="role">Role *</Label>
                  <Select value={userFormData.role} onValueChange={handleRoleChange}>
                    <SelectTrigger id="role">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="user">User (Assigned Steps Only)</SelectItem>
                      <SelectItem value="admin">Admin (Full Access & Settings)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label>Assigned Step Access</Label>
                  {userFormData.role === "admin" ? (
                    <span className="flex items-center gap-1 text-xs text-primary font-medium">
                      <Lock className="h-3 w-3" />
                      Auto-granted (Admin)
                    </span>
                  ) : (
                    <Button
                      type="button"
                      variant="link"
                      size="sm"
                      className="p-0 h-auto text-xs text-accent-foreground"
                      onClick={() => {
                        if (userFormData.assignedSteps.length === allSteps.length) {
                          setUserFormData((prev) => ({ ...prev, assignedSteps: [] }))
                        } else {
                          setUserFormData((prev) => ({ ...prev, assignedSteps: allSteps.map((s) => s.id) }))
                        }
                      }}
                    >
                      {userFormData.assignedSteps.length === allSteps.length ? "Deselect All" : "Select All Steps"}
                    </Button>
                  )}
                </div>
                {userFormData.role === "admin" && (
                  <p className="text-xs text-muted-foreground">
                    Admins automatically get access to every page — the step list below is locked and informational only.
                  </p>
                )}
                <div className="grid grid-cols-2 gap-2 max-h-48 overflow-y-auto border rounded-md p-3 bg-secondary/50">
                  {allSteps.map((step) => (
                    <div key={step.id} className="flex items-center space-x-2">
                      <Checkbox
                        id={step.id}
                        checked={userFormData.assignedSteps.includes(step.id)}
                        disabled={userFormData.role === "admin"}
                        onCheckedChange={(checked) => handleStepChange(step.id, checked as boolean)}
                      />
                      <Label
                        htmlFor={step.id}
                        className={`text-sm font-normal ${userFormData.role === "admin" ? "text-muted-foreground" : "cursor-pointer"}`}
                      >
                        {step.label}
                      </Label>
                    </div>
                  ))}
                </div>
              </div>
              <div className="space-y-1">
                <Label>CRM Name Access</Label>
                <p className="text-xs text-muted-foreground">
                  Automatic: if this user&apos;s Full Name is one of the CRMs (Master &gt; Dropdowns &gt; crm_name), they see only that
                  CRM&apos;s orders and clients in every stage. Admins and any other user see all.
                </p>
              </div>
              <div className="space-y-2">
                <Label>Location</Label>
                <p className="text-xs text-muted-foreground">
                  The user only sees orders from this location. Admins always see every location.
                </p>
                <Select
                  value={userFormData.role === "admin" ? ALL_LOCATIONS : userFormData.location || "NONE"}
                  onValueChange={(value) => setUserFormData((prev) => ({ ...prev, location: value === "NONE" ? "" : value }))}
                  disabled={userFormData.role === "admin"}
                >
                  <SelectTrigger>
                    <SelectValue placeholder="Not set" />
                  </SelectTrigger>
                  <SelectContent>
                    {userFormData.role === "admin" ? (
                      <SelectItem value={ALL_LOCATIONS}>All locations</SelectItem>
                    ) : (
                      <SelectItem value="NONE">Not set (sees all)</SelectItem>
                    )}
                    {ORDER_LOCATIONS.map((loc) => (
                      <SelectItem key={loc.label} value={loc.label}>{loc.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>Dashboard Role</Label>
                <p className="text-xs text-muted-foreground">
                  Decides which numbers this user&apos;s dashboard shows. HOD sees the whole team and each member&apos;s breakdown.
                  Left empty, the linked login&apos;s role is used.
                </p>
                <Select
                  value={userFormData.jobRole || "NONE"}
                  onValueChange={(value) => setUserFormData((prev) => ({ ...prev, jobRole: value === "NONE" ? "" : value }))}
                >
                  <SelectTrigger>
                    <SelectValue placeholder="Not set" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="NONE">Not set</SelectItem>
                    {JOB_ROLES.map((r) => (
                      <SelectItem key={r.value} value={r.value}>{r.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <div className="flex items-center space-x-2">
                  <Checkbox
                    id="user-is-hod"
                    checked={userFormData.isHod}
                    onCheckedChange={(checked) => setUserFormData((prev) => ({ ...prev, isHod: checked === true }))}
                  />
                  <Label htmlFor="user-is-hod" className="text-sm font-normal cursor-pointer">HOD</Label>
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <Button variant="outline" onClick={() => setIsUserDialogOpen(false)}>
                  Cancel
                </Button>
                <Button
                  onClick={handleUserSubmit}
                  disabled={!userFormData.username || !userFormData.fullName || (!editingUser && !userFormData.password)}
                  className="bg-primary hover:bg-primary/90 text-primary-foreground"
                >
                  {editingUser ? "Update User" : "Create User"}
                </Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>

        {/* DIALOG: Stage TAT Edit */}
        <Dialog open={isTatDialogOpen} onOpenChange={setIsTatDialogOpen}>
          <DialogContent className="max-w-lg">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <Clock className="h-5 w-5 text-primary" />
                Edit Stage Turnaround Time (TAT)
              </DialogTitle>
              <DialogDescription>
                Configure the planned duration for <span className="font-semibold text-foreground">{editingTat?.stage_label}</span>.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4 pt-2">
              <div className="space-y-1">
                <Label>Pipeline Stage</Label>
                <p className="text-sm font-medium">{editingTat?.stage_label}</p>
                <p className="text-xs font-mono text-muted-foreground">
                  {TAT_STAGE_OPTIONS.find((s) => s.key === editingTat?.stage_key)?.plannedField}
                </p>
              </div>

              <div className="bg-secondary p-3.5 rounded-lg border space-y-3">
                <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Duration Breakdown</div>
                <div className="grid grid-cols-3 gap-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="tatDays" className="text-xs">Days (1440m/d)</Label>
                    <Input
                      id="tatDays"
                      type="number"
                      min="0"
                      value={tatFormData.days}
                      onChange={(e) => handleTatFieldChange("days", e.target.value)}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="tatHours" className="text-xs">Hours (60m/h)</Label>
                    <Input
                      id="tatHours"
                      type="number"
                      min="0"
                      max="23"
                      value={tatFormData.hours}
                      onChange={(e) => handleTatFieldChange("hours", e.target.value)}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="tatMinutes" className="text-xs">Minutes</Label>
                    <Input
                      id="tatMinutes"
                      type="number"
                      min="0"
                      max="59"
                      value={tatFormData.minutes}
                      onChange={(e) => handleTatFieldChange("minutes", e.target.value)}
                    />
                  </div>
                </div>

                <div className="pt-2 border-t flex items-center justify-between text-sm">
                  <span className="text-muted-foreground">Total Duration:</span>
                  <span className="font-semibold text-primary">{formatDHM(tatFormData.totalMinutes)}</span>
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="tatDescription">Description / Rule Details</Label>
                <Input
                  id="tatDescription"
                  value={tatFormData.description}
                  onChange={(e) => setTatFormData((prev) => ({ ...prev, description: e.target.value }))}
                  placeholder="e.g. 5 working days from order creation"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <Button variant="outline" onClick={() => setIsTatDialogOpen(false)} disabled={savingTat}>
                  Cancel
                </Button>
                <Button
                  onClick={handleTatSave}
                  disabled={savingTat}
                  className="bg-primary hover:bg-primary/90 text-primary-foreground gap-2"
                >
                  {savingTat ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                  Save TAT Changes
                </Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>

        {/* DIALOG: Dropdown Value Add/Edit */}
        <Dialog open={isDropdownDialogOpen} onOpenChange={setIsDropdownDialogOpen}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <ListTree className="h-5 w-5 text-primary" />
                {editingDropdownOption ? "Edit Dropdown Value" : "Add Dropdown Value"}
              </DialogTitle>
              <DialogDescription>
                {editingDropdownOption ? "Update this value." : `Add a new value to ${formatCategoryLabel(dropdownFormData.category)}.`}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4 pt-2">
              <div className="space-y-2">
                <Label htmlFor="dropdownCategory">Category</Label>
                <Input id="dropdownCategory" value={formatCategoryLabel(dropdownFormData.category)} disabled />
              </div>
              <div className="space-y-2">
                <Label htmlFor="dropdownValue">Value *</Label>
                <Input
                  id="dropdownValue"
                  value={dropdownFormData.value}
                  onChange={(e) => setDropdownFormData((prev) => ({ ...prev, value: e.target.value }))}
                  placeholder="Enter value"
                  autoFocus
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <Button variant="outline" onClick={() => setIsDropdownDialogOpen(false)} disabled={savingDropdown}>
                  Cancel
                </Button>
                <Button
                  onClick={handleDropdownSave}
                  disabled={savingDropdown || !dropdownFormData.category || !dropdownFormData.value.trim()}
                  className="bg-primary hover:bg-primary/90 text-primary-foreground gap-2"
                >
                  {savingDropdown ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                  {editingDropdownOption ? "Save Changes" : "Add Value"}
                </Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>
        {confirmDialog}
      </div>
    </MainLayout>
  )
}
