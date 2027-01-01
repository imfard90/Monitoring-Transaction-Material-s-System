'use client';

import { Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { SearchableSelect } from '@/app/components/shared/SearchableSelect';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { OutSapFormItem } from '@/lib/types/inventory';
import { cn, sanitizeDigits } from '@/lib/utils';

interface OutSapMaterialListProps {
    items: OutSapFormItem[];
    setItems: React.Dispatch<React.SetStateAction<OutSapFormItem[]>>;
    materials: Record<string, unknown>[];
    isFetchingMaterials: boolean;
    isScraped: boolean;
    warehouseId: string;
    idReservasi: string;
    sapNumber: string;
    checkItemError: (item: OutSapFormItem) => boolean;
}

export function OutSapMaterialList({
    items,
    setItems,
    materials,
    isFetchingMaterials,
    isScraped,
    warehouseId,
    idReservasi,
    sapNumber,
    checkItemError,
}: OutSapMaterialListProps) {
    const handleAddItem = () => {
        setItems((prev) => [...prev, { id: crypto.randomUUID(), designator_id: '', qty_req: '' }]);
    };

    const handleRemoveItem = (index: number) => {
        setItems((prev) => prev.filter((_, i) => i !== index));
    };

    const handleItemChange = (index: number, field: string, value: string | number | null) => {
        setItems((prev) => {
            const newItems = [...prev];
            newItems[index] = { ...newItems[index], [field]: value };
            return newItems;
        });
    };

    const isAddDisabled = !warehouseId || !idReservasi.trim() || !sapNumber.trim() || isScraped;

    return (
        <div className="space-y-4 pt-4 border-t border-border">
            <div className="flex items-center justify-between">
                <h3 className="text-base font-semibold">Daftar Material</h3>
                <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleAddItem}
                    className="gap-2"
                    disabled={isAddDisabled}
                >
                    <Plus size={16} /> Tambah Material
                </Button>
            </div>

            {items.length === 0 ? (
                <div
                    className="text-center p-8 border border-dashed border-border/70 rounded-xl text-muted-foreground bg-muted/40"
                    role="status"
                >
                    Belum ada material yang ditambahkan. Klik Tambah Material untuk memilih
                    material.
                </div>
            ) : (
                <div className="space-y-3">
                    {items.map((item, index) => {
                        const isError = checkItemError(item);
                        const selectedMat = materials.find(
                            (m: Record<string, unknown>) => m.id?.toString() === item.designator_id
                        );
                        const errorReason = item.designator_id
                            ? selectedMat
                                ? Number(item.qty_req) > Number(selectedMat.qty)
                                    ? `Stok tidak mencukupi (Tersedia: ${selectedMat.qty})`
                                    : ''
                                : 'Material tidak ditemukan di gudang atau stok habis'
                            : 'Material belum dipilih';

                        return (
                            <div
                                key={item.id || index}
                                className={`flex flex-col sm:flex-row sm:items-end gap-3 p-4 border rounded-xl transition-colors ${
                                    isError && !isFetchingMaterials
                                        ? 'bg-destructive/10 border-destructive/50'
                                        : 'bg-muted/40 border-border/70'
                                }`}
                            >
                                <div className="flex-1 space-y-2">
                                    <Label className="text-xs flex gap-2">
                                        Material *
                                        {isError && !isFetchingMaterials && (
                                            <span className="text-destructive font-medium">
                                                ({errorReason})
                                            </span>
                                        )}
                                    </Label>
                                    <SearchableSelect
                                        options={materials.map((m: Record<string, unknown>) => ({
                                            value: m.id?.toString() || '',
                                            label: `${m.code} - ${m.description} (Stock: ${m.qty})`,
                                        }))}
                                        value={item.designator_id.toString()}
                                        onValueChange={(v) =>
                                            handleItemChange(index, 'designator_id', v)
                                        }
                                        placeholder={
                                            isScraped && item.designator_id
                                                ? 'Material terpilih'
                                                : 'Pilih Material'
                                        }
                                        disabled={isScraped}
                                    />
                                </div>

                                <div className="w-full sm:w-32 space-y-2">
                                    <Label htmlFor={`item_qty_${index}`} className="text-xs">
                                        Jumlah *
                                    </Label>
                                    <Input
                                        id={`item_qty_${index}`}
                                        aria-label={`Jumlah permintaan material baris ${index + 1}`}
                                        type="text"
                                        inputMode="numeric"
                                        placeholder="0"
                                        disabled={isScraped}
                                        value={
                                            item.qty_req === 0 || item.qty_req.toString() === ''
                                                ? ''
                                                : String(item.qty_req)
                                        }
                                        onChange={(e) => {
                                            const digits = sanitizeDigits(e.target.value);
                                            let val: string | number =
                                                digits === '' ? '' : parseInt(digits, 10);

                                            if (
                                                typeof val === 'number' &&
                                                selectedMat &&
                                                val > (selectedMat.qty as number)
                                            ) {
                                                val = selectedMat.qty as number;
                                                toast.error(
                                                    `Jumlah maksimal adalah ${selectedMat.qty}`
                                                );
                                            }

                                            handleItemChange(index, 'qty_req', val);
                                        }}
                                        className={cn(
                                            'text-right font-mono tabular-nums',
                                            isError &&
                                                !isFetchingMaterials &&
                                                'border-destructive/50 focus-visible:ring-destructive/30 bg-destructive/10'
                                        )}
                                    />
                                </div>

                                <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon"
                                    aria-label="Hapus baris material SAP"
                                    onClick={() => handleRemoveItem(index)}
                                    disabled={isScraped}
                                    className="text-destructive hover:text-destructive hover:bg-destructive/10 mt-2 sm:mt-0"
                                >
                                    <Trash2 size={16} />
                                </Button>
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
}
