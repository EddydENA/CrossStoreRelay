using System;
using System.Collections.Generic;
using System.Globalization;

namespace CrossStoreRelay.Client.Models
{
    /// <summary>
    /// 订单状态机枚举。
    /// Accepted 与 Rejected 为终态，进入后锁定操作按钮严禁回退。
    /// </summary>
    public enum OrderStatus
    {
        Created = 0,
        Pending = 1,
        Accepted = 2,
        Rejected = 3,
        Timeout = 4,
        Cancelled = 5
    }

    /// <summary>
    /// 订单明细条目。
    /// </summary>
    public class OrderItem
    {
        public string GoodsId { get; set; }
        public string Name { get; set; }
        public int CategoryId { get; set; }
        public string CategoryName { get; set; }
        public int Amount { get; set; }
        public long UnitPriceFen { get; set; }

        public OrderItem()
        {
            GoodsId = "";
            Name = "";
            CategoryId = 0;
            CategoryName = "";
            Amount = 1;
            UnitPriceFen = 0;
        }

        public decimal UnitPriceYuan
        {
            get { return UnitPriceFen / 100.0m; }
        }

        public long LineTotalFen
        {
            get { return UnitPriceFen * Amount; }
        }

        public Dictionary<string, object> ToPayload()
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["goods_id"] = GoodsId ?? "";
            d["name"] = Name ?? "";
            d["category_id"] = CategoryId;
            d["category_name"] = CategoryName ?? "";
            d["amount"] = Amount;
            d["unit_price_fen"] = UnitPriceFen;
            return d;
        }

        public static OrderItem FromPayload(Dictionary<string, object> dict)
        {
            OrderItem item = new OrderItem();
            item.GoodsId = JsonHelper.GetString(dict, "goods_id");
            item.Name = JsonHelper.GetString(dict, "name");
            item.CategoryId = JsonHelper.GetInt(dict, "category_id", 0);
            item.CategoryName = JsonHelper.GetString(dict, "category_name");
            item.Amount = JsonHelper.GetInt(dict, "amount", 1);
            item.UnitPriceFen = JsonHelper.GetLong(dict, "unit_price_fen", 0);
            return item;
        }
    }

    /// <summary>
    /// 统一订单记录模型。
    /// </summary>
    public class OrderRecord
    {
        public string OrderSn { get; set; }
        public string ParentOrderSn { get; set; }
        public int SplitIndex { get; set; }
        public int SplitTotal { get; set; }
        public string SourceStoreId { get; set; }
        public string TargetStoreId { get; set; }
        public string MerchantName { get; set; }
        public string ComputerName { get; set; }
        public int SaleChannel { get; set; }
        public List<OrderItem> Items { get; set; }
        public long TotalAmountFen { get; set; }
        public string Remark { get; set; }
        public OrderStatus Status { get; set; }
        public string RejectReason { get; set; }
        public string CancelReason { get; set; }
        public long CancelledAt { get; set; }
        public bool WasAccepted { get; set; }
        public long CreatedAt { get; set; }
        public long UpdatedAt { get; set; }
        public string SourceName { get; set; }
        public bool DeliveredAck { get; set; }
        public int EstimatedPrepMinutes { get; set; }
        public long LastAlertAt { get; set; }
        public long ReadyAt { get; set; }

        public OrderRecord()
        {
            OrderSn = "";
            ParentOrderSn = "";
            SplitIndex = 0;
            SplitTotal = 0;
            SourceStoreId = "";
            TargetStoreId = "";
            MerchantName = "";
            ComputerName = "";
            SaleChannel = 0;
            Items = new List<OrderItem>();
            TotalAmountFen = 0;
            Remark = "";
            Status = OrderStatus.Created;
            RejectReason = "";
            CancelReason = "";
            CancelledAt = 0;
            WasAccepted = false;
            CreatedAt = JsonHelper.UnixNow();
            UpdatedAt = CreatedAt;
            SourceName = "";
            DeliveredAck = false;
            EstimatedPrepMinutes = 0;
            LastAlertAt = 0;
            ReadyAt = 0;
        }

        /// <summary>
        /// 是否处于终态（已接单、已拒单或已取消）。
        /// </summary>
        public bool IsTerminal
        {
            get { return Status == OrderStatus.Accepted || Status == OrderStatus.Rejected || Status == OrderStatus.Cancelled; }
        }

        /// <summary>
        /// 是否属于合单拆出的子订单（同一笔顾客付款命中多家合作商户）。
        /// </summary>
        public bool IsSplitOrder
        {
            get { return SplitTotal > 1; }
        }

        /// <summary>
        /// 商户是否已手动标记「已出餐」。
        /// </summary>
        public bool IsReady
        {
            get { return ReadyAt > 0; }
        }

        public decimal TotalAmountYuan
        {
            get { return TotalAmountFen / 100.0m; }
        }

        public string GetStatusText()
        {
            switch (Status)
            {
                case OrderStatus.Created: return "已采集";
                case OrderStatus.Pending: return "已转发/待接单";
                case OrderStatus.Accepted: return IsReady ? "已接单 · 已出餐" : "商家已接单";
                case OrderStatus.Rejected: return "商家已拒单";
                case OrderStatus.Cancelled: return "已取消";
                case OrderStatus.Timeout: return "超时未接单";
                default: return Status.ToString();
            }
        }

        /// <summary>
        /// 根据默认菜单规则估算订单出餐时长（分钟）：
        /// 包含单人套餐类返回 15 分钟；仅含小吃类返回 10 分钟；其余返回 0。
        /// </summary>
        public int EstimatePrepMinutes()
        {
            if (EstimatedPrepMinutes > 0) return EstimatedPrepMinutes;
            bool hasSnack = false;
            if (Items != null)
            {
                string[] mealKeys = new string[] { "单人餐", "鸡块", "炸蛋锅", "巴沙鱼", "牛娃", "牛蛙", "牛肉拼鸡腿" };
                string[] snackKeys = new string[] { "小酥肉", "红薯条" };
                foreach (OrderItem item in Items)
                {
                    string name = item.Name ?? "";
                    foreach (string mk in mealKeys)
                    {
                        if (name.IndexOf(mk, StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            return 15;
                        }
                    }
                    foreach (string sk in snackKeys)
                    {
                        if (name.IndexOf(sk, StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            hasSnack = true;
                        }
                    }
                }
            }
            return hasSnack ? 10 : 0;
        }

        public string GetPrepText()
        {
            int mins = EstimatePrepMinutes();
            return mins > 0 ? (mins + "分钟") : "-";
        }

        public string GetItemsSummary()
        {
            if (Items == null || Items.Count == 0) return "";
            List<string> parts = new List<string>();
            foreach (OrderItem item in Items)
            {
                parts.Add(string.Format(CultureInfo.InvariantCulture, "{0}x{1}", item.Name, item.Amount));
            }
            return string.Join("、", parts.ToArray());
        }

        public void RecalculateTotal()
        {
            long sum = 0;
            if (Items != null)
            {
                foreach (OrderItem item in Items)
                {
                    sum += item.LineTotalFen;
                }
            }
            TotalAmountFen = sum;
        }

        public OrderRecord CloneWithItems(List<OrderItem> subset, string targetStoreId, string merchantName)
        {
            OrderRecord copy = new OrderRecord();
            copy.OrderSn = this.OrderSn;
            copy.ParentOrderSn = this.ParentOrderSn;
            copy.SplitIndex = this.SplitIndex;
            copy.SplitTotal = this.SplitTotal;
            copy.SourceStoreId = this.SourceStoreId;
            copy.TargetStoreId = targetStoreId ?? "";
            copy.MerchantName = merchantName ?? "";
            copy.ComputerName = this.ComputerName;
            copy.SaleChannel = this.SaleChannel;
            copy.Items = new List<OrderItem>();
            if (subset != null)
            {
                foreach (OrderItem it in subset)
                {
                    OrderItem ci = new OrderItem();
                    ci.GoodsId = it.GoodsId;
                    ci.Name = it.Name;
                    ci.CategoryId = it.CategoryId;
                    ci.CategoryName = it.CategoryName;
                    ci.Amount = it.Amount;
                    ci.UnitPriceFen = it.UnitPriceFen;
                    copy.Items.Add(ci);
                }
            }
            copy.RecalculateTotal();
            copy.Remark = this.Remark;
            copy.Status = this.Status;
            copy.RejectReason = this.RejectReason;
            copy.CreatedAt = this.CreatedAt;
            copy.UpdatedAt = this.UpdatedAt;
            copy.SourceName = this.SourceName;
            return copy;
        }

        public Dictionary<string, object> ToPayload()
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["order_sn"] = OrderSn ?? "";
            d["parent_order_sn"] = ParentOrderSn ?? "";
            d["split_index"] = SplitIndex;
            d["split_total"] = SplitTotal;
            d["source_store_id"] = SourceStoreId ?? "";
            d["target_store_id"] = TargetStoreId ?? "";
            d["merchant_name"] = MerchantName ?? "";
            d["computer_name"] = ComputerName ?? "";
            d["sale_channel"] = SaleChannel;
            d["total_amount_fen"] = TotalAmountFen;
            d["remark"] = Remark ?? "";
            d["status"] = Status.ToString();
            d["reject_reason"] = RejectReason ?? "";
            d["cancel_reason"] = CancelReason ?? "";
            d["cancelled_at"] = CancelledAt;
            d["was_accepted"] = WasAccepted;
            d["created_at"] = CreatedAt;
            d["updated_at"] = UpdatedAt;
            d["estimated_prep_minutes"] = EstimatePrepMinutes();
            d["ready_at"] = ReadyAt;

            List<object> itemList = new List<object>();
            if (Items != null)
            {
                foreach (OrderItem item in Items)
                {
                    itemList.Add(item.ToPayload());
                }
            }
            d["items"] = itemList;
            return d;
        }

        public static OrderRecord FromPayload(Dictionary<string, object> dict)
        {
            OrderRecord o = new OrderRecord();
            o.OrderSn = JsonHelper.GetString(dict, "order_sn");
            o.ParentOrderSn = JsonHelper.GetString(dict, "parent_order_sn");
            o.SplitIndex = JsonHelper.GetInt(dict, "split_index", 0);
            o.SplitTotal = JsonHelper.GetInt(dict, "split_total", 0);
            o.SourceStoreId = JsonHelper.GetString(dict, "source_store_id");
            o.TargetStoreId = JsonHelper.GetString(dict, "target_store_id");
            o.MerchantName = JsonHelper.GetString(dict, "merchant_name");
            o.ComputerName = JsonHelper.GetString(dict, "computer_name");
            o.SaleChannel = JsonHelper.GetInt(dict, "sale_channel", 0);
            o.TotalAmountFen = JsonHelper.GetLong(dict, "total_amount_fen", 0);
            o.Remark = JsonHelper.GetString(dict, "remark");
            o.RejectReason = JsonHelper.GetString(dict, "reject_reason");
            o.CancelReason = JsonHelper.GetString(dict, "cancel_reason");
            o.CancelledAt = JsonHelper.GetLong(dict, "cancelled_at", 0);
            o.WasAccepted = JsonHelper.GetBool(dict, "was_accepted", false);
            o.CreatedAt = JsonHelper.GetLong(dict, "created_at", JsonHelper.UnixNow());
            o.UpdatedAt = JsonHelper.GetLong(dict, "updated_at", o.CreatedAt);
            o.EstimatedPrepMinutes = JsonHelper.GetInt(dict, "estimated_prep_minutes", 0);
            o.ReadyAt = JsonHelper.GetLong(dict, "ready_at", 0);
            o.Status = ParseStatus(JsonHelper.GetString(dict, "status"));

            List<Dictionary<string, object>> items = JsonHelper.GetDictList(dict, "items");
            foreach (Dictionary<string, object> itemDict in items)
            {
                o.Items.Add(OrderItem.FromPayload(itemDict));
            }
            if (o.TotalAmountFen == 0 && o.Items.Count > 0)
            {
                o.RecalculateTotal();
            }
            return o;
        }

        public static OrderStatus ParseStatus(string text)
        {
            if (string.IsNullOrEmpty(text)) return OrderStatus.Pending;
            OrderStatus parsed;
            if (Enum.TryParse<OrderStatus>(text, true, out parsed))
            {
                return parsed;
            }
            return OrderStatus.Pending;
        }
    }
}
