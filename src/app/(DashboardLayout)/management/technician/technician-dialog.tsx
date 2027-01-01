'use client';

import { Check, ChevronsUpDown } from 'lucide-react';
import { useEffect, useState, useTransition } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
    Command,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
} from '@/components/ui/command';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ModalDialog } from '@/components/ui/modal-dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import { upsertTechnician } from './actions';

interface TechnicianDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    initialData?: {
        id?: number;
        nik?: string;
        name?: string;
        branch_id?: number;
        mitra_id?: number;
        wh_id?: number;
        is_active?: boolean;
    } | null;
    branches: { id: number; service_area: string; branch: string }[];
    mitras: { id: number; mitra_name: string | null }[];
    warehouses: { id: number; name: string }[];
}

export function TechnicianDialog({
    open,
    onOpenChange,
    initialData,
    branches,
    mitras,
    warehouses,
}: TechnicianDialogProps) {
    const [isPending, startTransition] = useTransition();
    const [branchOpen, setBranchOpen] = useState(false);
    const [warehouseOpen, setWarehouseOpen] = useState(false);
    const [mitraOpen, setMitraOpen] = useState(false);
    const [formData, setFormData] = useState({
        nik: '',
        name: '',
        branch_id: '',
        wh_id: '',
        mitra_id: '',
    });

    useEffect(() => {
        if (open) {
            if (initialData) {
                setFormData({
                    nik: initialData.nik || '',
                    name: initialData.name || '',
                    branch_id: initialData.branch_id ? String(initialData.branch_id) : '',
                    wh_id: initialData.wh_id ? String(initialData.wh_id) : '',
                    mitra_id: initialData.mitra_id ? String(initialData.mitra_id) : '',
                });
            } else {
                setFormData({
                    nik: '',
                    name: '',
                    branch_id: '',
                    wh_id: '',
                    mitra_id: '',
                });
            }
        }
    }, [open, initialData]);

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();

        if (
            !formData.nik ||
            !formData.name ||
            !formData.branch_id ||
            formData.branch_id === 'none' ||
            !formData.wh_id ||
            formData.wh_id === 'none' ||
            !formData.mitra_id ||
            formData.mitra_id === 'none'
        ) {
            toast.error('Semua field wajib diisi (NIK, Nama, Service Area, Gudang, dan Mitra)');
            return;
        }

        startTransition(async () => {
            try {
                await upsertTechnician({
                    id: initialData?.id,
                    nik: formData.nik,
                    name: formData.name,
                    branch_id:
                        formData.branch_id && formData.branch_id !== 'none'
                            ? Number(formData.branch_id)
                            : null,
                    wh_id: Number(formData.wh_id),
                    mitra_id:
                        formData.mitra_id && formData.mitra_id !== 'none'
                            ? Number(formData.mitra_id)
                            : null,
                });
                toast.success(
                    `Data teknisi berhasil ${initialData ? 'diperbarui' : 'ditambahkan'}`
                );
                onOpenChange(false);
            } catch (error: unknown) {
                toast.error(
                    error instanceof Error ? error.message : 'Gagal menyimpan data teknisi'
                );
            }
        });
    };

    return (
        <ModalDialog
            isOpen={open}
            onClose={() => onOpenChange(false)}
            title={initialData ? 'Edit Teknisi' : 'Tambah Teknisi'}
            className="sm:max-w-[425px]"
        >
            <form onSubmit={handleSubmit}>
                <div className="grid gap-4 py-4">
                    <div className="flex flex-col gap-2">
                        <Label htmlFor="nik">
                            NIK <span className="text-destructive">*</span>
                        </Label>
                        <Input
                            id="nik"
                            placeholder="Masukkan NIK"
                            value={formData.nik}
                            onChange={(e) => setFormData({ ...formData, nik: e.target.value })}
                            disabled={isPending}
                        />
                    </div>
                    <div className="flex flex-col gap-2">
                        <Label htmlFor="name">
                            Nama <span className="text-destructive">*</span>
                        </Label>
                        <Input
                            id="name"
                            placeholder="Masukkan Nama"
                            value={formData.name}
                            onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                            disabled={isPending}
                        />
                    </div>
                    <div className="flex flex-col gap-2">
                        <Label htmlFor="branch">
                            Service Area - Branch <span className="text-destructive">*</span>
                        </Label>
                        <Popover open={branchOpen} onOpenChange={setBranchOpen}>
                            <PopoverTrigger asChild>
                                <Button
                                    variant="outline"
                                    role="combobox"
                                    aria-expanded={branchOpen}
                                    aria-label="Pilih Service Area dan Branch"
                                    className="w-full justify-between font-normal h-9 px-3"
                                    disabled={isPending}
                                >
                                    <span className="truncate">
                                        {formData.branch_id
                                            ? branches.find(
                                                  (b) => String(b.id) === formData.branch_id
                                              )
                                                ? `${branches.find((b) => String(b.id) === formData.branch_id)?.service_area} - ${branches.find((b) => String(b.id) === formData.branch_id)?.branch}`
                                                : 'Pilih Service Area'
                                            : 'Pilih Service Area'}
                                    </span>
                                    <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                                </Button>
                            </PopoverTrigger>
                            <PopoverContent className="w-[375px] p-0" align="start">
                                <Command>
                                    <CommandInput placeholder="Cari branch..." />
                                    <CommandList>
                                        <CommandEmpty>Branch tidak ditemukan.</CommandEmpty>
                                        <CommandGroup>
                                            {branches.map((b) => (
                                                <CommandItem
                                                    key={b.id}
                                                    value={`${b.service_area} - ${b.branch}`}
                                                    onSelect={() => {
                                                        setFormData({
                                                            ...formData,
                                                            branch_id: String(b.id),
                                                        });
                                                        setBranchOpen(false);
                                                    }}
                                                >
                                                    <Check
                                                        className={cn(
                                                            'mr-2 h-4 w-4 shrink-0',
                                                            formData.branch_id === String(b.id)
                                                                ? 'opacity-100'
                                                                : 'opacity-0'
                                                        )}
                                                    />
                                                    <span className="truncate">
                                                        {b.service_area} - {b.branch}
                                                    </span>
                                                </CommandItem>
                                            ))}
                                        </CommandGroup>
                                    </CommandList>
                                </Command>
                            </PopoverContent>
                        </Popover>
                    </div>
                    <div className="flex flex-col gap-2">
                        <Label htmlFor="warehouse">
                            Gudang <span className="text-destructive">*</span>
                        </Label>
                        <Popover open={warehouseOpen} onOpenChange={setWarehouseOpen}>
                            <PopoverTrigger asChild>
                                <Button
                                    variant="outline"
                                    role="combobox"
                                    aria-expanded={warehouseOpen}
                                    aria-label="Pilih gudang"
                                    className="w-full justify-between font-normal h-9 px-3"
                                    disabled={isPending}
                                >
                                    <span className="truncate">
                                        {formData.wh_id
                                            ? warehouses.find(
                                                  (w) => String(w.id) === formData.wh_id
                                              )?.name || 'Pilih Gudang'
                                            : 'Pilih Gudang'}
                                    </span>
                                    <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                                </Button>
                            </PopoverTrigger>
                            <PopoverContent className="w-[375px] p-0" align="start">
                                <Command>
                                    <CommandInput placeholder="Cari gudang..." />
                                    <CommandList>
                                        <CommandEmpty>Gudang tidak ditemukan.</CommandEmpty>
                                        <CommandGroup>
                                            {warehouses.map((w) => (
                                                <CommandItem
                                                    key={w.id}
                                                    value={w.name}
                                                    onSelect={() => {
                                                        setFormData({
                                                            ...formData,
                                                            wh_id: String(w.id),
                                                        });
                                                        setWarehouseOpen(false);
                                                    }}
                                                >
                                                    <Check
                                                        className={cn(
                                                            'mr-2 h-4 w-4 shrink-0',
                                                            formData.wh_id === String(w.id)
                                                                ? 'opacity-100'
                                                                : 'opacity-0'
                                                        )}
                                                    />
                                                    <span className="truncate">{w.name}</span>
                                                </CommandItem>
                                            ))}
                                        </CommandGroup>
                                    </CommandList>
                                </Command>
                            </PopoverContent>
                        </Popover>
                    </div>
                    <div className="flex flex-col gap-2">
                        <Label htmlFor="mitra">
                            Mitra <span className="text-destructive">*</span>
                        </Label>
                        <Popover open={mitraOpen} onOpenChange={setMitraOpen}>
                            <PopoverTrigger asChild>
                                <Button
                                    variant="outline"
                                    role="combobox"
                                    aria-expanded={mitraOpen}
                                    aria-label="Pilih mitra"
                                    className="w-full justify-between font-normal h-9 px-3"
                                    disabled={isPending}
                                >
                                    <span className="truncate">
                                        {formData.mitra_id
                                            ? mitras.find((m) => String(m.id) === formData.mitra_id)
                                                  ?.mitra_name
                                            : 'Pilih Mitra'}
                                    </span>
                                    <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                                </Button>
                            </PopoverTrigger>
                            <PopoverContent className="w-[375px] p-0" align="start">
                                <Command>
                                    <CommandInput placeholder="Cari mitra..." />
                                    <CommandList>
                                        <CommandEmpty>Mitra tidak ditemukan.</CommandEmpty>
                                        <CommandGroup>
                                            {mitras.map((m) => (
                                                <CommandItem
                                                    key={m.id}
                                                    value={m.mitra_name || ''}
                                                    onSelect={() => {
                                                        setFormData({
                                                            ...formData,
                                                            mitra_id: String(m.id),
                                                        });
                                                        setMitraOpen(false);
                                                    }}
                                                >
                                                    <Check
                                                        className={cn(
                                                            'mr-2 h-4 w-4 shrink-0',
                                                            formData.mitra_id === String(m.id)
                                                                ? 'opacity-100'
                                                                : 'opacity-0'
                                                        )}
                                                    />
                                                    <span className="truncate">{m.mitra_name}</span>
                                                </CommandItem>
                                            ))}
                                        </CommandGroup>
                                    </CommandList>
                                </Command>
                            </PopoverContent>
                        </Popover>
                    </div>
                </div>
                <div className="flex justify-end gap-2 mt-6 pt-4 border-t">
                    <Button
                        type="button"
                        variant="outline"
                        onClick={() => onOpenChange(false)}
                        disabled={isPending}
                    >
                        Batal
                    </Button>
                    <Button type="submit" disabled={isPending}>
                        {isPending ? 'Menyimpan...' : 'Simpan'}
                    </Button>
                </div>
            </form>
        </ModalDialog>
    );
}
