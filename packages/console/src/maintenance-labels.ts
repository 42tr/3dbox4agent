export const orderStatus = {
  in_progress: '进行中', awaiting_verification: '待独立复核', accepted: '已验收',
  incomplete_evidence: '验收证据不完整', awaiting_stock: '等待备件', awaiting_vehicle: '等待运输车',
};

export function equipmentName(id: string) {
  return id === 'equipment-main' ? '主设备' : id === 'equipment-aux' ? '辅助设备' : id;
}
