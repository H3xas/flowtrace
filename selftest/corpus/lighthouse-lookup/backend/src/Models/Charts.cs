namespace Lighthouse.Api.Models
{
    public class ChartQuery
    {
        public string Terms { get; set; }
        public bool Enhanced { get; set; }
    }

    public class BuoyQuery
    {
        public string Name { get; set; }
    }

    public class ChartContext
    {
        public string Terms { get; set; }
        public bool Enhanced { get; set; }
    }

    public class ChartResult
    {
        public int Hits { get; set; }
    }
}
