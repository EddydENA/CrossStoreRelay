using System;
using CrossStoreRelay.Client.Models;

namespace CrossStoreRelay.Client.DataSources
{
    /// <summary>
    /// 本地测试用模拟数据源（可手动触发模拟订单或模拟呼叫）。
    /// </summary>
    public class MockOrderSource : IOrderDataSource, ICallDataSource
    {
        private int _seq = 1;

        public event Action<OrderRecord> OrderCaptured;
        public event Action<CallRecord> CallCaptured;

        public string Name
        {
            get { return "模拟数据源(Mock)"; }
        }

        public void Start()
        {
        }

        public void Stop()
        {
        }

        /// <summary>
        /// 触发一条模拟单人订单。
        /// </summary>
        public OrderRecord EmitMockOrder(string computerName, string itemName, string categoryName, int amount, long unitPriceFen, string remark)
        {
            OrderRecord order = new OrderRecord();
            order.OrderSn = "MOCK" + JsonHelper.BeijingNow().ToString("yyyyMMddHHmmss") + (_seq++);
            order.ComputerName = string.IsNullOrEmpty(computerName) ? "YY66" : computerName;
            order.SaleChannel = 1;
            order.Remark = remark ?? "";
            order.CreatedAt = JsonHelper.UnixNow();
            order.UpdatedAt = order.CreatedAt;
            order.Status = OrderStatus.Created;
            order.SourceName = Name;

            OrderItem item = new OrderItem();
            item.GoodsId = "MOCK_" + _seq;
            item.Name = string.IsNullOrEmpty(itemName) ? "招牌鸡排饭 [微辣]" : itemName;
            item.CategoryName = string.IsNullOrEmpty(categoryName) ? "示例餐饮" : categoryName;
            item.Amount = amount > 0 ? amount : 1;
            item.UnitPriceFen = unitPriceFen > 0 ? unitPriceFen : 2500;
            order.Items.Add(item);
            order.RecalculateTotal();

            Action<OrderRecord> handler = OrderCaptured;
            if (handler != null) handler(order);
            return order;
        }

        /// <summary>
        /// 触发一条示例商户组合测试单（单人套餐 + 小吃，预计出餐 15 分钟）。
        /// </summary>
        public OrderRecord EmitDemoComboOrder(string computerName)
        {
            OrderRecord order = new OrderRecord();
            order.OrderSn = "DEMO" + JsonHelper.BeijingNow().ToString("yyyyMMddHHmmss") + (_seq++);
            order.ComputerName = string.IsNullOrEmpty(computerName) ? "A08" : computerName;
            order.SaleChannel = 1;
            order.Remark = "少辣，含米饭一份";
            order.CreatedAt = JsonHelper.UnixNow();
            order.UpdatedAt = order.CreatedAt;
            order.Status = OrderStatus.Created;
            order.SourceName = Name;

            OrderItem meal = new OrderItem();
            meal.GoodsId = "DEMO_MEAL";
            meal.Name = "招牌鸡排饭 [微辣]";
            meal.CategoryName = "示例餐饮";
            meal.Amount = 1;
            meal.UnitPriceFen = 2500;
            order.Items.Add(meal);

            OrderItem snack = new OrderItem();
            snack.GoodsId = "DEMO_SNACK";
            snack.Name = "黄金薯条";
            snack.CategoryName = "示例餐饮";
            snack.Amount = 1;
            snack.UnitPriceFen = 1600;
            order.Items.Add(snack);

            order.RecalculateTotal();

            Action<OrderRecord> handler = OrderCaptured;
            if (handler != null) handler(order);
            return order;
        }

        public CallRecord EmitMockCall(string host, string role)
        {
            CallRecord call = new CallRecord();
            call.Host = string.IsNullOrEmpty(host) ? "YY28" : host;
            call.Role = string.IsNullOrEmpty(role) ? "服务员" : role;
            call.Title = call.Host + "号机呼叫" + call.Role;
            call.CreatedAt = JsonHelper.UnixNow();
            call.CallId = "mock_call_" + call.Host + "_" + call.CreatedAt + "_" + (_seq++);
            call.SourceName = Name;

            Action<CallRecord> handler = CallCaptured;
            if (handler != null) handler(call);
            return call;
        }
    }
}
