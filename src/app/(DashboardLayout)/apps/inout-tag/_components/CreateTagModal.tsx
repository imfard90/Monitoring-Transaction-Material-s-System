'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronsUpDown, HelpCircle, Plus, Trash2 } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import type { Control } from 'react-hook-form';
import { Controller, useFieldArray, useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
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
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
} from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { useWarehouses } from '@/hooks/use-warehouses';
import { queryKeys } from '@/lib/query-keys';
import { generateIdempotencyKey, setIdempotencyKey } from '@/lib/security/idempotency-client';
import { cn, sanitizeDigits } from '@/lib/utils';
import { createTag, getMaterialsWithStock, getWarehouses } from '../_actions/tag-actions';

interface CreateTagModalProps {
    isOpen: boolean;
    onClose: () => void;
}

interface MaterialStock {
    id: number;
    code: string | null;
    description: string | null;
    unit: string | null;
    qty_stock: number | string | null;
}

const createTagSchema = z
    .object({
        fromWhId: z
            .number({ message: 'Gudang asal wajib dipilih' })
            .positive('Gudang asal wajib dipilih'),
        toWhId: z
            .number({ message: 'Gudang tujuan wajib dipilih' })
            .positive('Gudang tujuan wajib dipilih'),
        requestId: z.string().trim(),
        vendorName: z.string().trim(),
        cost: z.number().min(0, 'Biaya tidak boleh negatif'),
        items: z
            .array(
                z.object({
                    designator_id: z
                        .number({ message: 'Pilih material' })
                        .positive('Pilih material'),
                    qty: z.number({ message: 'Jumlah harus > 0' }).positive('Jumlah harus > 0'),
                })
            )
            .min(1, 'Minimal satu material harus ditambahkan'),
    })
    .refine((data) => data.fromWhId !== data.toWhId, {
        message: 'Gudang Asal dan Gudang Tujuan tidak boleh sama',
        path: ['toWhId'],
    });

type CreateTagFormValues = z.infer<typeof createTagSchema>;

export default function CreateTagModal({ isOpen, onClose }: CreateTagModalProps) {
    const queryClient = useQueryClient();
    const formId = useId();

    const [openFrom, setOpenFrom] = useState(false);
    const [openTo, setOpenTo] = useState(false);

    const {
        control,
        handleSubmit,
        watch,
        setValue,
        reset,
        formState: { errors, isSubmitting },
    } = useForm<CreateTagFormValues>({
        resolver: zodResolver(createTagSchema),
        defaultValues: {
            fromWhId: undefined,
            toWhId: undefined,
            requestId: '',
            vendorName: '',
            cost: 0,
            items: [{ designator_id: undefined, qty: '' as unknown as number }],
        },
    });

    const { fields, append, remove } = useFieldArray({
        control,
        name: 'items',
    });

    const fromWhId = watch('fromWhId');
    const toWhId = watch('toWhId');

    // Queries
    const { warehouses } = useWarehouses(getWarehouses);

    const { data: matRes } = useQuery({
        queryKey: queryKeys.materials.byWarehouse(fromWhId),
        queryFn: () => getMaterialsWithStock(fromWhId ?? null),
        enabled: Boolean(fromWhId),
    });

    const materials = matRes?.data || [];

    // Reset form when modal opens
    useEffect(() => {
        if (isOpen) {
            reset({
                fromWhId: undefined,
                toWhId: undefined,
                requestId: '',
                vendorName: '',
                cost: 0,
                items: [{ designator_id: undefined, qty: '' as unknown as number }],
            });
        }
    }, [isOpen, reset]);

    const createMutation = useMutation({
        mutationFn: async (values: CreateTagFormValues) => {
            const idemKey = generateIdempotencyKey();
            setIdempotencyKey(idemKey, 'inventoryTx');

            return createTag({
                fromWhId: values.fromWhId,
                toWhId: values.toWhId,
                requestId: values.requestId,
                vendorName: values.vendorName,
                cost: values.cost,
                items: values.items.map((i) => ({
                    designator_id: i.designator_id,
                    qty: Number(i.qty),
                })),
                idemKey,
            });
        },
        onSuccess: (res) => {
            if (res.success) {
                toast.success(`Tag berhasil dibuat: ${res.id_trx}`);
                queryClient.invalidateQueries({ queryKey: queryKeys.inoutTag.all });
                queryClient.invalidateQueries({ queryKey: queryKeys.materials.all });
                onClose();
            } else {
                toast.error(res.error || 'Gagal membuat tag');
            }
        },
        onError: (error: Error) => {
            toast.error(error.message);
        },
    });

    const onSubmit = (values: CreateTagFormValues) => {
        createMutation.mutate(values);
    };

    return (
        <ModalDialog
            isOpen={isOpen}
            onClose={onClose}
            title="Buat Tag Material"
            description="Buat permintaan mutasi material antar gudang atau penerimaan vendor."
            className="sm:max-w-225"
            preventOutsideClose
            footer={
                <>
                    <Button
                        type="button"
                        variant="outline"
                        onClick={onClose}
                        disabled={createMutation.isPending || isSubmitting}
                    >
                        Batal
                    </Button>
                    <Button
                        type="submit"
                        form={formId}
                        disabled={createMutation.isPending || isSubmitting}
                    >
                        {createMutation.isPending || isSubmitting ? 'Menyimpan...' : 'Simpan Tag'}
                    </Button>
                </>
            }
        >
            <form id={formId} onSubmit={handleSubmit(onSubmit)} className="space-y-6 min-w-0">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                    {/* LEFT COLUMN */}
                    <div className="space-y-4">
                        <div className="space-y-2">
                            <Label>Gudang Asal</Label>
                            <Popover open={openFrom} onOpenChange={setOpenFrom}>
                                <PopoverTrigger asChild>
                                    <Button
                                        variant="outline"
                                        role="combobox"
                                        aria-expanded={openFrom}
                                        aria-label="Pilih gudang asal"
                                        className={cn(
                                            'w-full justify-between font-normal h-9 px-3',
                                            errors.fromWhId && 'border-destructive'
                                        )}
                                    >
                                        <span className="truncate">
                                            {fromWhId
                                                ? warehouses.find((w) => w.id === fromWhId)?.name
                                                : 'Pilih Gudang Asal...'}
                                        </span>
                                        <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                                    </Button>
                                </PopoverTrigger>
                                <PopoverContent className="w-75 p-0" align="start">
                                    <Command>
                                        <CommandInput placeholder="Cari gudang asal..." />
                                        <CommandEmpty>Gudang tidak ditemukan.</CommandEmpty>
                                        <CommandList>
                                            <CommandGroup>
                                                {warehouses.map((wh) => (
                                                    <CommandItem
                                                        key={wh.id}
                                                        value={wh.name}
                                                        onSelect={() => {
                                                            setValue('fromWhId', wh.id, {
                                                                shouldValidate: true,
                                                            });
                                                            setOpenFrom(false);
                                                        }}
                                                    >
                                                        <Check
                                                            className={cn(
                                                                'mr-2 h-4 w-4 shrink-0',
                                                                fromWhId === wh.id
                                                                    ? 'opacity-100'
                                                                    : 'opacity-0'
                                                            )}
                                                        />
                                                        <span className="truncate">
                                                            {wh.name} ({wh.branch})
                                                        </span>
                                                    </CommandItem>
                                                ))}
                                            </CommandGroup>
                                        </CommandList>
                                    </Command>
                                </PopoverContent>
                            </Popover>
                            {errors.fromWhId && (
                                <p className="text-xs text-destructive">
                                    {errors.fromWhId.message}
                                </p>
                            )}
                        </div>

                        <div className="space-y-2">
                            <Label>Gudang Tujuan</Label>
                            <Popover open={openTo} onOpenChange={setOpenTo}>
                                <PopoverTrigger asChild>
                                    <Button
                                        variant="outline"
                                        role="combobox"
                                        aria-expanded={openTo}
                                        aria-label="Pilih gudang tujuan"
                                        className={cn(
                                            'w-full justify-between font-normal h-9 px-3',
                                            errors.toWhId && 'border-destructive'
                                        )}
                                    >
                                        <span className="truncate">
                                            {toWhId
                                                ? warehouses.find((w) => w.id === toWhId)?.name
                                                : 'Pilih Gudang Tujuan...'}
                                        </span>
                                        <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                                    </Button>
                                </PopoverTrigger>
                                <PopoverContent className="w-75 p-0" align="start">
                                    <Command>
                                        <CommandInput placeholder="Cari gudang tujuan..." />
                                        <CommandEmpty>Gudang tidak ditemukan.</CommandEmpty>
                                        <CommandList>
                                            <CommandGroup>
                                                {warehouses.map((wh) => (
                                                    <CommandItem
                                                        key={wh.id}
                                                        value={wh.name}
                                                        onSelect={() => {
                                                            setValue('toWhId', wh.id, {
                                                                shouldValidate: true,
                                                            });
                                                            setOpenTo(false);
                                                        }}
                                                    >
                                                        <Check
                                                            className={cn(
                                                                'mr-2 h-4 w-4 shrink-0',
                                                                toWhId === wh.id
                                                                    ? 'opacity-100'
                                                                    : 'opacity-0'
                                                            )}
                                                        />
                                                        <span className="truncate">
                                                            {wh.name} ({wh.branch})
                                                        </span>
                                                    </CommandItem>
                                                ))}
                                            </CommandGroup>
                                        </CommandList>
                                    </Command>
                                </PopoverContent>
                            </Popover>
                            {errors.toWhId && (
                                <p className="text-xs text-destructive">{errors.toWhId.message}</p>
                            )}
                        </div>
                    </div>

                    {/* RIGHT COLUMN */}
                    <div className="space-y-4">
                        <div className="space-y-2">
                            <div className="flex items-center gap-2">
                                <Label htmlFor="create_tag_request_id">Request ID</Label>
                                <TooltipProvider>
                                    <Tooltip>
                                        <TooltipTrigger asChild>
                                            <HelpCircle
                                                size={14}
                                                className="text-muted-foreground cursor-help"
                                            />
                                        </TooltipTrigger>
                                        <TooltipContent>
                                            <p>Kosongkan jika belum ada</p>
                                        </TooltipContent>
                                    </Tooltip>
                                </TooltipProvider>
                            </div>
                            <Controller
                                control={control}
                                name="requestId"
                                render={({ field }) => (
                                    <Input
                                        id="create_tag_request_id"
                                        placeholder="Contoh: REQ-2026-001"
                                        {...field}
                                    />
                                )}
                            />
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            <div className="space-y-2">
                                <Label htmlFor="create_tag_vendor">Vendor</Label>
                                <Controller
                                    control={control}
                                    name="vendorName"
                                    render={({ field }) => (
                                        <Input
                                            id="create_tag_vendor"
                                            placeholder="Swakelola"
                                            {...field}
                                        />
                                    )}
                                />
                            </div>
                            <div className="space-y-2">
                                <Label htmlFor="create_tag_cost">Biaya (Rp)</Label>
                                <Controller
                                    control={control}
                                    name="cost"
                                    render={({ field }) => (
                                        <Input
                                            id="create_tag_cost"
                                            type="text"
                                            inputMode="numeric"
                                            placeholder="0"
                                            className="text-right font-mono tabular-nums"
                                            value={
                                                field.value === 0 || !field.value
                                                    ? ''
                                                    : String(field.value)
                                            }
                                            onChange={(e) => {
                                                const digits = sanitizeDigits(e.target.value);
                                                field.onChange(
                                                    digits === '' ? 0 : parseInt(digits, 10)
                                                );
                                            }}
                                        />
                                    )}
                                />
                            </div>
                        </div>
                    </div>
                </div>

                {/* MATERIALS SECTION */}
                <div className="space-y-3">
                    <div className="flex justify-between items-center">
                        <Label className="text-base font-semibold">Daftar Material</Label>
                        <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() =>
                                append({
                                    designator_id: undefined as unknown as number,
                                    qty: '' as unknown as number,
                                })
                            }
                            className="gap-2"
                        >
                            <Plus size={14} /> Tambah Material
                        </Button>
                    </div>

                    {errors.items?.message && (
                        <p className="text-xs text-destructive">{errors.items.message}</p>
                    )}

                    <div className="border rounded-md overflow-x-auto min-w-0">
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead className="w-12 text-center">No</TableHead>
                                    <TableHead>Designator / Kode</TableHead>
                                    <TableHead>Deskripsi</TableHead>
                                    <TableHead className="w-24">Satuan</TableHead>
                                    <TableHead className="w-24 text-right">Stok</TableHead>
                                    <TableHead className="w-32 text-right">Jumlah</TableHead>
                                    <TableHead className="w-16 text-center">Aksi</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {fields.length === 0 ? (
                                    <TableRow>
                                        <TableCell
                                            colSpan={7}
                                            className="text-center text-muted-foreground py-6"
                                        >
                                            Belum ada material yang ditambahkan. Klik "Tambah
                                            Material" untuk memulai.
                                        </TableCell>
                                    </TableRow>
                                ) : (
                                    fields.map((fieldItem, index) => {
                                        return (
                                            <MaterialRowItem
                                                key={fieldItem.id}
                                                index={index}
                                                control={control}
                                                materials={materials}
                                                onRemove={() => remove(index)}
                                            />
                                        );
                                    })
                                )}
                            </TableBody>
                        </Table>
                    </div>
                </div>
            </form>
        </ModalDialog>
    );
}

// Extracted component to manage individual row popover state
function MaterialRowItem({
    index,
    control,
    materials,
    onRemove,
}: {
    index: number;
    control: Control<CreateTagFormValues>;
    materials: MaterialStock[];
    onRemove: () => void;
}) {
    const [open, setOpen] = useState(false);

    return (
        <TableRow>
            <TableCell className="text-center font-medium">{index + 1}</TableCell>
            <TableCell>
                <Controller
                    control={control}
                    name={`items.${index}.designator_id`}
                    render={({ field }) => {
                        const selectedMat = materials.find((m) => m.id === field.value);

                        return (
                            <Popover open={open} onOpenChange={setOpen}>
                                <PopoverTrigger asChild>
                                    <Button
                                        variant="outline"
                                        role="combobox"
                                        aria-expanded={open}
                                        aria-label={`Pilih kode material baris ${index + 1}`}
                                        className="w-full justify-between font-normal h-8 px-2"
                                    >
                                        <span className="truncate max-w-37.5">
                                            {selectedMat ? selectedMat.code : 'Pilih Kode...'}
                                        </span>
                                        <ChevronsUpDown className="ml-2 h-3 w-3 shrink-0 opacity-50" />
                                    </Button>
                                </PopoverTrigger>
                                <PopoverContent className="w-75 p-0" align="start">
                                    <Command>
                                        <CommandInput placeholder="Cari kode material..." />
                                        <CommandEmpty>Material tidak ditemukan.</CommandEmpty>
                                        <CommandList>
                                            <CommandGroup>
                                                {materials.map((m) => (
                                                    <CommandItem
                                                        key={m.id}
                                                        value={m.code || ''}
                                                        onSelect={() => {
                                                            field.onChange(m.id);
                                                            setOpen(false);
                                                        }}
                                                    >
                                                        <Check
                                                            className={cn(
                                                                'mr-2 h-4 w-4 shrink-0',
                                                                field.value === m.id
                                                                    ? 'opacity-100'
                                                                    : 'opacity-0'
                                                            )}
                                                        />
                                                        <span className="truncate">
                                                            {m.code} - {m.description}
                                                        </span>
                                                    </CommandItem>
                                                ))}
                                            </CommandGroup>
                                        </CommandList>
                                    </Command>
                                </PopoverContent>
                            </Popover>
                        );
                    }}
                />
            </TableCell>
            <Controller
                control={control}
                name={`items.${index}.designator_id`}
                render={({ field }) => {
                    const selectedMat = materials.find((m) => m.id === field.value);
                    return (
                        <>
                            <TableCell
                                className="text-sm text-muted-foreground truncate max-w-50"
                                title={selectedMat?.description || '-'}
                            >
                                {selectedMat?.description || '-'}
                            </TableCell>
                            <TableCell className="text-sm">{selectedMat?.unit || '-'}</TableCell>
                            <TableCell className="text-sm font-mono font-semibold text-right tabular-nums">
                                {selectedMat?.qty_stock ?? '-'}
                            </TableCell>
                        </>
                    );
                }}
            />
            <TableCell>
                <Controller
                    control={control}
                    name={`items.${index}.qty`}
                    render={({ field, fieldState }) => (
                        <div>
                            <Input
                                id={`create_tag_item_qty_${index}`}
                                aria-label={`Jumlah kuantitas baris ${index + 1}`}
                                type="text"
                                inputMode="numeric"
                                placeholder="0"
                                className={cn(
                                    'h-8 text-right font-mono tabular-nums',
                                    fieldState.error && 'border-destructive'
                                )}
                                value={field.value === 0 || !field.value ? '' : String(field.value)}
                                onChange={(e) => {
                                    const digits = sanitizeDigits(e.target.value);
                                    field.onChange(digits === '' ? '' : parseInt(digits, 10));
                                }}
                            />
                            {fieldState.error && (
                                <p className="text-xs text-destructive mt-0.5">
                                    {fieldState.error.message}
                                </p>
                            )}
                        </div>
                    )}
                />
            </TableCell>
            <TableCell className="text-center">
                <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label="Hapus baris material"
                    className="h-8 w-8 text-destructive hover:text-destructive hover:bg-destructive/10"
                    onClick={onRemove}
                >
                    <Trash2 size={14} />
                </Button>
            </TableCell>
        </TableRow>
    );
}
